import { Client } from "@lng2004/discord.js-selfbot-v13";
import { config } from "./config/config.js";
import { createLogger, sanitizeSecrets } from "./utils/logger.js";
import { IptvService } from "./services/iptvService.js";
import { StreamManager } from "./services/streamManager.js";
import { StateStore } from "./services/stateStore.js";
import { AuthService } from "./services/authService.js";
import { MediaProvidersService } from "./services/mediaProvidersService.js";
import { DebridService } from "./services/debridService.js";
import { LocalLibraryService } from "./services/localLibraryService.js";
import { RecorderService } from "./services/recorderService.js";
import { ensureYtDlp } from "./services/ytDlpHelper.js";
import { AutomationService } from "./services/automationService.js";
import { CommandHandler } from "./commands/commandHandler.js";
import { WebPanelServer } from "./web/webServer.js";

const logger = createLogger("Main");

async function bootstrap() {
  logger.info("Démarrage du Discord IPTV Streamer...");

  const client = new Client();
  const stateStore = new StateStore(config);
  const authService = new AuthService({ stateStore, config });
  const iptvService = new IptvService(config.iptv);
  const mediaProviders = new MediaProvidersService({ stateStore });
  const debridService = new DebridService({ stateStore });
  const localLibrary = new LocalLibraryService({ stateStore });
  const recorderService = new RecorderService({ config, stateStore, localLibrary });
  const streamManager = new StreamManager(client, config, {
    stateStore,
    iptvService,
    mediaProviders,
    debridService,
    localLibrary,
    recorderService,
  });
  const automationService = new AutomationService({
    client,
    config,
    iptvService,
    streamManager,
    stateStore,
  });
  const commandHandler = new CommandHandler({
    client,
    config,
    iptvService,
    streamManager,
    stateStore,
    automationService,
    mediaProviders,
  });
  const webPanel = new WebPanelServer({
    client,
    config,
    iptvService,
    streamManager,
    stateStore,
    automationService,
    authService,
    mediaProviders,
    debridService,
    localLibrary,
    recorderService,
  });

  // 1. Vérification préalable de FFmpeg sur la machine (Windows / Linux)
  try {
    const ffmpegVersion = await streamManager.verifyFfmpegAvailable();
    logger.info(`FFmpeg validé : ${ffmpegVersion}`);
  } catch (err) {
    logger.error(err.message);
    process.exit(1);
  }

  // 2. Préchargement de la playlist IPTV + infos d'abonnement en arrière-plan
  iptvService.getChannels().catch((err) => {
    logger.warn(
      `Préchargement IPTV échoué au démarrage (sera retenté à la première commande) : ${err.message}`
    );
  });
  iptvService.getAccountInfo().catch(() => {});
  ensureYtDlp().catch((err) => {
    logger.warn(`yt-dlp non prêt au démarrage (sera retenté à la demande) : ${err.message}`);
  });

  // 3. Démarrage du panel web localhost & des automatisations
  automationService.start();
  try {
    await webPanel.start();
  } catch (err) {
    logger.error(`Impossible de démarrer le panel web : ${err.message}`);
  }

  // 4. Événements Discord
  client.on("ready", () => {
    logger.info(
      `Connecté sur Discord en tant que ${client.user?.tag || client.user?.username} (ID: ${client.user?.id})`
    );
    const activePrefix = stateStore.getSettings().prefix || config.discord.prefix;
    logger.info(
      `Écoute active des commandes (préfixe "${activePrefix}") pour OWNER_ID=${config.discord.ownerId}`
    );
    automationService.applyPresence(true);
    webPanel.notifyVoiceUpdate().catch(() => {});
  });

  client.on("messageCreate", (message) => {
    commandHandler.handleMessage(message).catch((err) => {
      logger.error(
        `Exception non interceptée dans handleMessage : ${sanitizeSecrets(err?.message || err)}`
      );
    });
  });

  // Synchronise les voice_states initiaux reçus dans READY_SUPPLEMENTAL
  // (non géré nativement par discord.js-selfbot-v13 : sinon les membres déjà en vocal au démarrage sont invisibles)
  client.on("raw", (packet) => {
    if (packet?.t !== "READY_SUPPLEMENTAL" || !Array.isArray(packet?.d?.guilds)) return;
    let synced = 0;
    for (const gData of packet.d.guilds) {
      const guild = client.guilds.cache.get(gData?.id);
      if (!guild || !Array.isArray(gData.voice_states)) continue;
      for (const vs of gData.voice_states) {
        if (!vs?.user_id) continue;
        try {
          guild.voiceStates._add({ ...vs, guild_id: guild.id });
          synced += 1;
        } catch {
          // ignore état vocal incomplet
        }
      }
    }
    if (synced > 0) {
      logger.info(`READY_SUPPLEMENTAL : ${synced} état(s) vocal(aux) initial(aux) synchronisé(s).`);
      webPanel.notifyVoiceUpdate().catch(() => {});
    }
  });

  // Synchronise en temps réel la détection de salon vocal + Auto-Stop salon vide + arrêt si expulsé
  client.on("voiceStateUpdate", (oldState, newState) => {
    automationService.onVoiceStateUpdate();

    if (newState.id === config.discord.ownerId || oldState.id === config.discord.ownerId) {
      webPanel.notifyVoiceUpdate().catch(() => {});
    }

    if (!client.user || oldState.id !== client.user.id) return;

    const wasInVoice = Boolean(oldState.channelId);
    const isInVoice = Boolean(newState.channelId);

    if (wasInVoice && !isInVoice) {
      logger.warn("Le compte de stream a été déconnecté du salon vocal : arrêt propre de FFmpeg.");
      streamManager.leaveVoice().catch((err) => {
        logger.error(`Erreur lors du nettoyage post-déconnexion vocale : ${err.message}`);
      });
    }
  });

  client.on("error", (err) => {
    logger.error(`Erreur client Discord : ${sanitizeSecrets(err?.message || err)}`);
  });

  // 5. Gestion de l'arrêt propre (Ctrl+C, systemd stop, kill)
  let isShuttingDown = false;
  const gracefulShutdown = async (signalName) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`Signal ${signalName} reçu : fermeture propre en cours...`);

    const forceExitTimer = setTimeout(() => {
      logger.warn("Arrêt forcé après délai de sécurité (6s).");
      process.exit(0);
    }, 6000);
    forceExitTimer.unref?.();

    try {
      automationService.stop();
    } catch {
      // ignore
    }

    try {
      await webPanel.stop();
    } catch {
      // ignore
    }

    try {
      await recorderService.shutdown();
    } catch {
      // ignore
    }

    try {
      await streamManager.shutdown();
    } catch (err) {
      logger.error(`Erreur lors de l'arrêt du StreamManager : ${err.message}`);
    }

    try {
      client.destroy();
    } catch {
      // ignore
    }

    logger.info("Arrêt terminé proprement.");
    process.exit(0);
  };

  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    logger.error(`Promesse rejetée non gérée : ${sanitizeSecrets(String(reason))}`);
  });

  process.on("uncaughtException", (err) => {
    logger.error(
      `Exception non gérée : ${sanitizeSecrets(err?.stack || err?.message || String(err))}`
    );
  });

  // 6. Connexion au compte utilisateur Discord
  await client.login(config.discord.userToken);
}

bootstrap().catch((err) => {
  logger.error(`Échec critique au démarrage : ${sanitizeSecrets(err?.message || err)}`);
  process.exit(1);
});

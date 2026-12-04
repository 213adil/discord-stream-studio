import { createLogger, sanitizeSecrets } from "../utils/logger.js";
import {
  findOwnerVoiceChannel,
  checkVoicePermissions,
  formatUptime,
  formatMemoryUsage,
  splitDiscordMessage,
} from "../utils/voiceHelper.js";

const logger = createLogger("Commands");

/**
 * Routeur et exécuteur de commandes Discord.
 * Filtre strictement tous les messages pour n'accepter QUE OWNER_ID.
 */
export class CommandHandler {
  /**
   * @param {{ client: any, config: any, iptvService: import("../services/iptvService.js").IptvService, streamManager: import("../services/streamManager.js").StreamManager, stateStore?: import("../services/stateStore.js").StateStore, automationService?: import("../services/automationService.js").AutomationService }} deps
   */
  constructor({
    client,
    config,
    iptvService,
    streamManager,
    stateStore = null,
    automationService = null,
    mediaProviders = null,
  }) {
    this.client = client;
    this.config = config;
    this.iptvService = iptvService;
    this.streamManager = streamManager;
    this.stateStore = stateStore;
    this.automationService = automationService;
    this.mediaProviders = mediaProviders;
    /** @type {Set<string>} Votes actifs pour !voteskip (réinitialisés à chaque changement de média) */
    this._skipVotes = new Set();
    this.streamManager?.events?.on?.("trackChanged", () => {
      this._skipVotes.clear();
    });
  }

  _getPrefix() {
    return this.stateStore?.getSettings()?.prefix || this.config.discord.prefix;
  }

  /**
   * Point d'entrée de l'événement `messageCreate`.
   * @param {any} message
   */
  async handleMessage(message) {
    if (!message || !message.author || !message.content) return;

    const prefix = this._getPrefix();
    const rawContent = message.content.trim();
    if (!rawContent.startsWith(prefix)) return;

    const withoutPrefix = rawContent.slice(prefix.length).trim();
    if (!withoutPrefix) return;

    const [rawCommand, ...args] = withoutPrefix.split(/\s+/);
    const command = rawCommand.toLowerCase();
    const argString = args.join(" ").trim();

    // Sécurité stricte : commandes admin réservées à OWNER_ID & onglet Accès
    // Exception Mode Soirée (Watch Party) : !request et !voteskip ouverts aux membres du même salon vocal
    const isAuthorized = this.stateStore
      ? this.stateStore.isUserAuthorized(message.author.id)
      : message.author.id === this.config.discord.ownerId;

    const isWatchPartyCmd = ["request", "req", "sr", "voteskip", "vs"].includes(command);
    if (!isAuthorized) {
      const wpEnabled = Boolean(this.stateStore?.getSettings()?.watchPartyEnabled);
      if (!wpEnabled || !isWatchPartyCmd) return;
      if (!this._isMemberInBotVoice(message.author.id)) return;
    }

    logger.info(
      `Commande reçue (${isAuthorized ? "OWNER/ACCÈS" : `WATCH-PARTY:${message.author.username}`}) : ${prefix}${command}${argString ? ` ${argString}` : ""}`
    );

    try {
      switch (command) {
        case "request":
        case "req":
        case "sr":
          await this._cmdRequest(message, argString);
          break;
        case "voteskip":
        case "vs":
          await this._cmdVoteSkip(message);
          break;
        case "iptv":
        case "play":
          await this._cmdIptv(message, argString);
          break;
        case "search":
        case "find":
          await this._cmdSearch(message, argString);
          break;
        case "stop":
          await this._cmdStop(message);
          break;
        case "leave":
        case "disconnect":
        case "deco":
          await this._cmdLeave(message);
          break;
        case "qualite":
        case "quality":
          await this._cmdQuality(message, args);
          break;
        case "codec":
          await this._cmdCodec(message, args);
          break;
        case "volume":
        case "vol":
          await this._cmdVolume(message, args);
          break;
        case "seek":
          await this._cmdSeek(message, args);
          break;
        case "pause":
          await this._cmdPause(message);
          break;
        case "resume":
        case "reprendre":
          await this._cmdResume(message);
          break;
        case "next":
        case "suivant":
          await this._cmdNext(message);
          break;
        case "queue":
        case "q":
        case "file":
          await this._cmdQueue(message, argString);
          break;
        case "url":
          await this._cmdUrl(message, args);
          break;
        case "twitch":
        case "tw":
          await this._cmdTwitch(message, argString);
          break;
        case "youtube":
        case "yt":
          await this._cmdYouTube(message, argString);
          break;
        case "music":
        case "musique":
        case "spotify":
        case "deezer":
        case "ytm":
          await this._cmdMusic(message, command, argString);
          break;
        case "timer":
        case "sleep":
          await this._cmdTimer(message, args);
          break;
        case "epg":
        case "programme":
          await this._cmdEpg(message, argString);
          break;
        case "status":
        case "statut":
          await this._cmdStatus(message);
          break;
        case "refresh":
        case "reload":
          await this._cmdRefresh(message);
          break;
        case "help":
        case "aide":
          await this._cmdHelp(message);
          break;
        default:
          // Ignore les commandes inconnues (évite les conflits avec d'autres bots du serveur)
          break;
      }
    } catch (err) {
      const safeError = sanitizeSecrets(err?.message || String(err));
      logger.error(`Erreur lors de l'exécution de ${prefix}${command} : ${safeError}`);
      await this._reply(message, `❌ **Erreur :** ${safeError}`);
    }
  }

  /**
   * !iptv <nom_chaine | #index>
   */
  async _cmdIptv(message, query) {
    const p = this.config.discord.prefix;
    if (!query) {
      await this._reply(
        message,
        `⚠️ Usage : \`${p}iptv <nom_chaine>\` ou \`${p}iptv #<numero>\` (après \`${p}search\`).`
      );
      return;
    }

    // 1. Détection automatique du salon vocal de l'auteur de la commande (ou fallback OWNER_ID)
    let ownerVoice = await findOwnerVoiceChannel(
      this.client,
      message.author.id,
      message.guild || null
    );
    if (!ownerVoice && message.author.id !== this.config.discord.ownerId) {
      ownerVoice = await findOwnerVoiceChannel(
        this.client,
        this.config.discord.ownerId,
        message.guild || null
      );
    }

    if (!ownerVoice) {
      await this._reply(
        message,
        "❌ Impossible de détecter votre salon vocal. Rejoignez d'abord un salon vocal sur un serveur partagé avec le compte de stream."
      );
      return;
    }

    // 2. Vérification des permissions vocales / Go Live
    const permCheck = checkVoicePermissions(ownerVoice.channel, this.client.user);
    if (!permCheck.ok) {
      await this._reply(
        message,
        `❌ Permissions manquantes dans **${ownerVoice.channel.name}** : \`${permCheck.missing.join(", ")}\`.`
      );
      return;
    }

    // 3. Recherche de la chaîne IPTV
    const channel = await this.iptvService.findBestChannel(query);
    if (!channel) {
      await this._reply(
        message,
        `❌ Aucune chaîne trouvée pour \`${query}\`. Essayez \`${p}search <mot_cle>\` pour lister les chaînes disponibles.`
      );
      return;
    }

    const q = this.streamManager.quality;
    await this._reply(
      message,
      `⏳ Connexion à **${ownerVoice.channel.name}** et lancement de **${channel.name}** (*${channel.group}*) en \`${q.resolution} @ ${q.fps} FPS\`...`
    );

    // 4. Lancement (avec variantes fallback automatiques en cas de flux 4XX/458 mort)
    const fallbackCandidates = await this.iptvService.getFallbackCandidates(channel, 3);
    await this.streamManager.startChannel(ownerVoice, channel, { fallbackCandidates });
    this.stateStore?.recordEvent({
      type: "play",
      title: `Lecture lancée : ${channel.name}`,
      details: `${ownerVoice.guild.name} · ${ownerVoice.channel.name} (${q.resolution} @ ${q.fps}fps)`,
      source: "discord",
    });

    await this._reply(
      message,
      `📺 **Stream actif !**\n` +
        `• **Chaîne :** ${channel.name} (*${channel.group}*)\n` +
        `• **Salon vocal :** ${ownerVoice.channel.name} (${ownerVoice.guild.name})\n` +
        `• **Qualité :** ${q.resolution} @ ${q.fps} FPS (${this.config.stream.videoCodec} / ${q.bitrateVideo} kbps)`
    );
  }

  /**
   * !search <mot_cle>
   */
  async _cmdSearch(message, query) {
    const p = this.config.discord.prefix;
    if (!query) {
      await this._reply(message, `⚠️ Usage : \`${p}search <mot_cle>\` (ex: \`${p}search canal\`).`);
      return;
    }

    const results = await this.iptvService.searchChannels(query, 15);
    if (results.length === 0) {
      await this._reply(message, `🔍 Aucune chaîne trouvée pour \`${query}\`.`);
      return;
    }

    const lines = results.map(
      (ch, idx) => `**#${idx + 1}** — \`${ch.name}\` *(${ch.group})*`
    );

    const header = `🔍 **Résultats pour \`${query}\` (${results.length} chaînes affichées) :**\n`;
    const footer = `\n💡 Astuce : tapez \`${p}iptv #1\` (ou le numéro souhaité) pour lancer directement une chaîne de cette liste.`;

    await this._reply(message, `${header}${lines.join("\n")}${footer}`);
  }

  /**
   * !stop
   */
  async _cmdStop(message) {
    const currentStatus = this.streamManager.getStatus();
    if (currentStatus.status === "idle" && !currentStatus.channel) {
      await this._reply(message, "ℹ️ Aucun stream n'est actuellement en cours.");
      return;
    }

    const stoppedName = currentStatus.channel?.name || "le flux";
    await this.streamManager.stopStream();
    this.stateStore?.recordEvent({
      type: "stop",
      title: `Stream arrêté : ${stoppedName}`,
      details: currentStatus.voice?.channelName
        ? `${currentStatus.voice.guildName} · ${currentStatus.voice.channelName}`
        : "",
      source: "discord",
    });

    const suffix = this.config.stream.stopLeavesVoice
      ? "et déconnexion du salon vocal effectuée."
      : "(le compte reste dans le salon vocal pour un zapping rapide ; utilisez `!leave` pour quitter).";

    await this._reply(message, `⏹️ Stream **${stoppedName}** arrêté proprement ${suffix}`);
  }

  /**
   * !leave
   */
  async _cmdLeave(message) {
    await this.streamManager.leaveVoice();
    this.stateStore?.recordEvent({
      type: "leave",
      title: "Déconnexion du salon vocal",
      source: "discord",
    });
    await this._reply(message, "👋 Stream coupé et compte déconnecté du salon vocal.");
  }

  /**
   * !qualite <720p|1080p> <30|60>
   */
  async _cmdQuality(message, args) {
    const p = this.config.discord.prefix;
    if (args.length < 2) {
      const q = this.streamManager.quality;
      await this._reply(
        message,
        `⚠️ Usage : \`${p}qualite <720p|1080p> <25|30|50|60>\`\nQualité actuelle : **${q.resolution} @ ${q.fps} FPS** (${q.bitrateVideo} kbps).`
      );
      return;
    }

    const [resolution, fps] = args;
    const { quality, restarted } = await this.streamManager.setQuality(resolution, fps);

    const statusLine = restarted
      ? "🔄 Stream actif redémarré à la volée avec la nouvelle qualité !"
      : "✅ Nouvelle qualité enregistrée pour le prochain stream.";

    await this._reply(
      message,
      `🎚️ **Qualité réglée sur \`${quality.resolution} @ ${quality.fps} FPS\`** ` +
        `(cible ${quality.bitrateVideo} kbps / max ${quality.bitrateVideoMax} kbps).\n${statusLine}`
    );
  }

  /**
   * !codec <H264|VP8>
   */
  async _cmdCodec(message, args) {
    const p = this.config.discord.prefix;
    if (args.length < 1) {
      await this._reply(
        message,
        `⚠️ Usage : \`${p}codec <H264|VP8>\`\nCodec actif : **${this.streamManager.videoCodec}**.`
      );
      return;
    }

    const { codec, restarted } = await this.streamManager.setCodec(args[0]);
    const note = restarted
      ? "🔄 Stream actif redémarré à la volée avec ce codec !"
      : "✅ Codec enregistré pour le prochain stream.";

    await this._reply(message, `🎞️ **Codec vidéo réglé sur \`${codec}\`**.\n${note}`);
  }

  /**
   * !volume <0-200>
   */
  async _cmdVolume(message, args) {
    const p = this.config.discord.prefix;
    if (args.length < 1) {
      await this._reply(
        message,
        `🔊 Volume actuel : **${this.streamManager.volumePercent}%**. Usage : \`${p}volume <0-200>\`.`
      );
      return;
    }
    const { volume, restarted } = await this.streamManager.setVolume(args[0]);
    this.stateStore?.recordEvent({
      type: "volume",
      title: `Volume réglé à ${volume}%`,
      source: "discord",
    });
    await this._reply(
      message,
      `🔊 **Volume réglé sur \`${volume}%\`**${restarted ? " (flux relancé à la volée)." : "."}`
    );
  }

  /**
   * !seek <MM:SS | HH:MM:SS | +30 | -30>
   */
  async _cmdSeek(message, args) {
    const p = this.config.discord.prefix;
    const raw = (args[0] || "").trim();
    if (!raw) {
      await this._reply(
        message,
        `⚠️ Usage : \`${p}seek 00:45:00\`, \`${p}seek 12:30\`, \`${p}seek +30\` ou \`${p}seek -30\`.`
      );
      return;
    }

    const st = this.streamManager.getStatus();
    if (!st.playback?.isVod) {
      await this._reply(message, "❌ `!seek` est disponible uniquement sur un film VOD ou un épisode.");
      return;
    }

    let targetSec = 0;
    if (/^[+-]\d+$/.test(raw)) {
      targetSec = Math.max(0, (st.playback.positionSec || 0) + Number.parseInt(raw, 10));
    } else if (/^\d+$/.test(raw)) {
      targetSec = Number.parseInt(raw, 10);
    } else {
      const parts = raw.split(":").map((n) => Number.parseInt(n, 10));
      if (parts.some((n) => Number.isNaN(n)) || parts.length < 2 || parts.length > 3) {
        await this._reply(message, `❌ Format invalide. Exemple : \`${p}seek 12:30\` ou \`${p}seek 01:15:00\`.`);
        return;
      }
      targetSec =
        parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    }

    const res = await this.streamManager.seek(targetSec);
    this.stateStore?.recordEvent({
      type: "seek",
      title: `Seek VOD à ${formatUptime(res.positionSec * 1000)}`,
      details: st.channel?.name || "",
      source: "discord",
    });
    await this._reply(message, `⏩ Lecture déplacée à **\`${formatUptime(res.positionSec * 1000)}\`** !`);
  }

  /**
   * !pause
   */
  async _cmdPause(message) {
    const res = await this.streamManager.pause();
    const pos = formatUptime((res.status.playback?.positionSec || 0) * 1000);
    await this._reply(
      message,
      `⏸️ **${res.status.channel?.name || "VOD"}** mis en pause à \`${pos}\`. Tapez \`${this._getPrefix()}resume\` pour reprendre.`
    );
  }

  /**
   * !resume
   */
  async _cmdResume(message) {
    const res = await this.streamManager.resume();
    const pos = formatUptime((res.status.playback?.positionSec || 0) * 1000);
    await this._reply(
      message,
      `▶️ Reprise de **${res.status.channel?.name || "VOD"}** à \`${pos}\` !`
    );
  }

  /**
   * !next
   */
  async _cmdNext(message) {
    const res = await this.streamManager.playNext();
    await this._reply(message, `⏭️ Passage au média suivant : **${res.item.name}** !`);
  }

  /**
   * !queue [nom_chaine | clear]
   */
  async _cmdQueue(message, argString) {
    const p = this._getPrefix();
    if (!argString) {
      const q = this.streamManager.getQueue();
      if (!q.length) {
        await this._reply(
          message,
          `📋 La file d'attente est vide. Utilisez \`${p}queue <nom_chaine>\` ou le bouton \`+\` sur le panel.`
        );
        return;
      }
      const lines = q.slice(0, 15).map((item, i) => `**#${i + 1}** — ${item.name} *(${item.group || item.type})*`);
      await this._reply(message, `📋 **File d'attente (${q.length}) :**\n${lines.join("\n")}`);
      return;
    }

    if (argString.toLowerCase() === "clear" || argString.toLowerCase() === "vider") {
      this.streamManager.clearQueue();
      await this._reply(message, "🗑️ File d'attente vidée.");
      return;
    }

    const ch = await this.iptvService.findBestChannel(argString);
    if (!ch) {
      await this._reply(message, `❌ Chaîne introuvable pour \`${argString}\`.`);
      return;
    }
    const { queue } = this.streamManager.enqueue({
      type: ch.type,
      id: ch.id,
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
    });
    await this._reply(message, `➕ **${ch.name}** ajouté en position **#${queue.length}** dans la file d'attente.`);
  }

  /**
   * !url <lien_ou_fichier> [titre]
   */
  async _cmdUrl(message, args) {
    const p = this._getPrefix();
    const url = (args[0] || "").trim();
    if (!url) {
      await this._reply(message, `⚠️ Usage : \`${p}url <lien_http_ou_m3u8_ou_mp4> [titre]\`.`);
      return;
    }
    const title = args.slice(1).join(" ").trim();

    let ownerVoice = await findOwnerVoiceChannel(this.client, message.author.id, message.guild || null);
    if (!ownerVoice && message.author.id !== this.config.discord.ownerId) {
      ownerVoice = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId, message.guild || null);
    }
    if (!ownerVoice) {
      await this._reply(message, "❌ Rejoignez d'abord un salon vocal sur Discord.");
      return;
    }
    const permCheck = checkVoicePermissions(ownerVoice.channel, this.client.user);
    if (!permCheck.ok) {
      await this._reply(message, `❌ Permissions manquantes : \`${permCheck.missing.join(", ")}\`.`);
      return;
    }

    await this._reply(message, `⏳ Analyse et lancement de l'URL personnalisée dans **${ownerVoice.channel.name}**...`);
    await this.streamManager.startCustomUrl(ownerVoice, { url, title });
    const st = this.streamManager.getStatus();
    this.stateStore?.recordEvent({
      type: "play",
      title: `URL directe : ${st.channel?.name || "Flux"}`,
      details: `${ownerVoice.guild.name} · ${ownerVoice.channel.name}`,
      source: "discord",
    });
    await this._reply(message, `🎬 **Flux personnalisé actif :** ${st.channel?.name}`);
  }

  async _resolveCommandVoice(message) {
    let ownerVoice = await findOwnerVoiceChannel(this.client, message.author.id, message.guild || null);
    if (!ownerVoice && message.author.id !== this.config.discord.ownerId) {
      ownerVoice = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId, message.guild || null);
    }
    if (!ownerVoice) {
      await this._reply(message, "❌ Rejoignez d'abord un salon vocal sur Discord.");
      return null;
    }
    const permCheck = checkVoicePermissions(ownerVoice.channel, this.client.user);
    if (!permCheck.ok) {
      await this._reply(message, `❌ Permissions manquantes : \`${permCheck.missing.join(", ")}\`.`);
      return null;
    }
    return ownerVoice;
  }

  /**
   * !twitch <chaine_ou_url>
   */
  async _cmdTwitch(message, query) {
    const p = this._getPrefix();
    if (!this.mediaProviders) {
      await this._reply(message, "❌ Service Twitch indisponible.");
      return;
    }
    if (!query) {
      await this._reply(message, `⚠️ Usage : \`${p}twitch <nom_streamer_ou_lien>\` (ex: \`${p}twitch kamet0\`).`);
      return;
    }
    const voice = await this._resolveCommandVoice(message);
    if (!voice) return;

    await this._reply(message, `🟣 Résolution du live Twitch **${query}**...`);
    const playable = await this.mediaProviders.resolveTwitchPlayable(query);
    await this.streamManager.startChannel(voice, playable, { autoResume: false });
    this.stateStore?.recordEvent({
      type: "twitch",
      title: `Live Twitch : ${playable.name}`,
      details: `${voice.guild.name} · ${voice.channel.name}`,
      source: "discord",
    });
    await this._reply(message, `🟣 **Live Twitch actif :** ${playable.name} dans **${voice.channel.name}** !`);
  }

  /**
   * !yt / !youtube <recherche_ou_url>
   */
  async _cmdYouTube(message, query) {
    const p = this._getPrefix();
    if (!this.mediaProviders) {
      await this._reply(message, "❌ Service YouTube indisponible.");
      return;
    }
    if (!query) {
      await this._reply(message, `⚠️ Usage : \`${p}yt <recherche_ou_lien_youtube>\`.`);
      return;
    }
    const voice = await this._resolveCommandVoice(message);
    if (!voice) return;

    await this._reply(message, `🔴 Résolution YouTube pour **${query}**...`);
    const playable = await this.mediaProviders.resolveYouTubePlayable(query);
    await this.streamManager.startChannel(voice, playable, { autoResume: false });
    this.stateStore?.recordEvent({
      type: "youtube",
      title: `YouTube : ${playable.name}`,
      details: `${voice.guild.name} · ${voice.channel.name}`,
      source: "discord",
    });
    await this._reply(message, `🔴 **YouTube actif :** ${playable.name} dans **${voice.channel.name}** !`);
  }

  /**
   * !music / !spotify / !deezer / !ytm <titre_ou_lien>
   */
  async _cmdMusic(message, cmdName, query) {
    const p = this._getPrefix();
    if (!this.mediaProviders) {
      await this._reply(message, "❌ Service Musique indisponible.");
      return;
    }
    if (!query) {
      await this._reply(
        message,
        `⚠️ Usage : \`${p}${cmdName} <titre artiste | lien Spotify / Deezer / YT Music>\`.`
      );
      return;
    }
    const voice = await this._resolveCommandVoice(message);
    if (!voice) return;

    let provider = "ytmusic";
    if (cmdName === "spotify" || /open\.spotify\.com/i.test(query)) provider = "spotify";
    else if (cmdName === "deezer" || /deezer\.com|deezer\.page\.link/i.test(query)) provider = "deezer";

    await this._reply(message, `🎵 Préparation de **${query}** (${provider.toUpperCase()} + écran TV & paroles)...`);

    let tracks = [];
    if (/open\.spotify\.com/i.test(query)) {
      const sp = await this.mediaProviders.resolveSpotifyUrl(query);
      tracks = sp.tracks || [];
    } else if (/deezer\.com|deezer\.page\.link/i.test(query)) {
      const dz = await this.mediaProviders.resolveDeezerUrl(query);
      tracks = dz.tracks || [];
    } else {
      const searchRes =
        provider === "deezer"
          ? await this.mediaProviders.searchDeezer(query, "deezer")
          : await this.mediaProviders.searchYtMusic(query);
      if (searchRes.tracks?.length) tracks = [searchRes.tracks[0]];
      else tracks = [{ title: query, artist: "", provider }];
    }

    if (tracks.length === 0) {
      await this._reply(message, `❌ Aucun titre trouvé pour \`${query}\`.`);
      return;
    }

    const first = tracks[0];
    const playable = await this.mediaProviders.resolveMusicPlayable(first, {
      fetchLyrics: this.streamManager.musicLyrics,
    });
    await this.streamManager.startChannel(voice, playable, { autoResume: false });

    // Si un album ou une playlist Spotify/Deezer a été collée, met les autres titres dans la file !
    if (tracks.length > 1) {
      for (const extra of tracks.slice(1, 50)) {
        this.streamManager.enqueue({
          type: "music",
          id: extra.id,
          name: `${extra.artist} — ${extra.title}`,
          group: provider.toUpperCase(),
          logo: extra.cover || "",
          track: extra,
        });
      }
    }

    this.stateStore?.recordEvent({
      type: "music",
      title: `Musique (${provider.toUpperCase()}) : ${playable.name}`,
      details: `${voice.guild.name} · ${voice.channel.name}`,
      source: "discord",
    });

    const extraNote = tracks.length > 1 ? ` *(+ ${Math.min(tracks.length - 1, 49)} titres ajoutés à la file)*` : "";
    const lyrNote = playable.musicMeta?.lrcEntries?.length ? " · paroles synchro ✅" : "";
    await this._reply(message, `🎵 **Lecture musicale active :** ${playable.name}${lyrNote}${extraNote}`);
  }

  _isMemberInBotVoice(userId) {
    const v = this.streamManager.voiceState;
    if (!v?.guildId || !v?.channelId) return false;
    const guild = this.client.guilds?.cache?.get(v.guildId);
    const ch = guild?.channels?.cache?.get(v.channelId);
    return Boolean(ch?.members?.has?.(userId));
  }

  /**
   * !request <titre_ou_lien> (Mode Watch Party : ajoute une musique à la file d'attente)
   */
  async _cmdRequest(message, query) {
    const p = this._getPrefix();
    if (!this.mediaProviders) {
      await this._reply(message, "❌ Service Musique indisponible.");
      return;
    }
    if (!query) {
      await this._reply(message, `⚠️ Usage : \`${p}request <titre artiste ou lien Spotify/Deezer/YT>\`.`);
      return;
    }

    // Anti-spam : max 3 requêtes en attente par utilisateur non-admin
    const isAuth = this.stateStore?.isUserAuthorized(message.author.id);
    if (!isAuth) {
      const userPending = this.streamManager
        .getQueue()
        .filter((q) => q.requestedBy === message.author.id).length;
      if (userPending >= 3) {
        await this._reply(
          message,
          `⏳ Tu as déjà **3 titres** en attente dans la file. Attends qu'un passe avant d'en demander un autre !`
        );
        return;
      }
    }

    const cleanQuery = String(query || "").trim().slice(0, 200);
    let parsedHost = "";
    try {
      if (/^https?:\/\//i.test(cleanQuery)) {
        parsedHost = new URL(cleanQuery).hostname.toLowerCase();
      }
    } catch {
      parsedHost = "";
    }

    let track = null;
    if (parsedHost === "open.spotify.com" || parsedHost.endsWith(".spotify.com")) {
      const sp = await this.mediaProviders.resolveSpotifyUrl(cleanQuery);
      track = sp.tracks?.[0] || null;
    } else if (
      parsedHost === "deezer.com" ||
      parsedHost.endsWith(".deezer.com") ||
      parsedHost === "deezer.page.link"
    ) {
      const dz = await this.mediaProviders.resolveDeezerUrl(cleanQuery);
      track = dz.tracks?.[0] || null;
    } else {
      const res = await this.mediaProviders.searchYtMusic(cleanQuery);
      track = res.tracks?.[0] || null;
    }

    if (!track) {
      await this._reply(message, `❌ Aucun titre trouvé pour \`${query}\`.`);
      return;
    }

    const { queue } = this.streamManager.enqueue({
      type: "music",
      id: track.id,
      name: `${track.artist} — ${track.title}`,
      group: `Requête · ${message.author.username}`,
      logo: track.cover || "",
      track,
      requestedBy: message.author.id,
    });

    this.stateStore?.recordEvent({
      type: "request",
      title: `Requête (${message.author.username}) : ${track.artist} — ${track.title}`,
      source: "discord",
    });

    await this._reply(
      message,
      `🎶 **${track.artist} — ${track.title}** ajouté à la file en position **#${queue.length}** *(demandé par ${message.author.username})* !`
    );
  }

  /**
   * !voteskip (Mode Watch Party : vote pour passer au média suivant)
   */
  async _cmdVoteSkip(message) {
    const st = this.streamManager.getStatus();
    if (!st.channel || !["running", "paused"].includes(st.status)) {
      await this._reply(message, "ℹ️ Rien n'est en cours de lecture.");
      return;
    }

    const v = this.streamManager.voiceState;
    const guild = v?.guildId ? this.client.guilds?.cache?.get(v.guildId) : null;
    const ch = guild?.channels?.cache?.get(v?.channelId);
    const selfId = this.client.user?.id;
    let humans = 0;
    if (ch?.members) {
      for (const m of ch.members.values()) {
        if (m.id !== selfId) humans += 1;
      }
    }
    const needed = Math.max(1, Math.ceil(Math.max(1, humans) * 0.5));
    this._skipVotes.add(message.author.id);

    if (this._skipVotes.size >= needed) {
      this._skipVotes.clear();
      try {
        const res = await this.streamManager.playNext();
        await this._reply(message, `⏭️ **Vote validé !** Passage à **${res.item.name}**.`);
      } catch {
        await this.streamManager.stopStream();
        await this._reply(message, "⏭️ **Vote validé !** Lecture arrêtée (file vide).");
      }
    } else {
      await this._reply(
        message,
        `🗳️ **Vote skip enregistré :** ${this._skipVotes.size}/${needed} votes requis pour passer **${st.channel.name}**.`
      );
    }
  }

  /**
   * !timer <minutes | fin | off>
   */
  async _cmdTimer(message, args) {
    const p = this._getPrefix();
    if (!this.automationService) {
      await this._reply(message, "❌ Service de minuteur indisponible.");
      return;
    }
    const arg = (args[0] || "").toLowerCase().trim();
    if (!arg) {
      const snap = this.automationService.getSnapshot().sleepTimer;
      const msg = !snap.active
        ? `⏲️ Aucun minuteur actif. Usage : \`${p}timer 60\`, \`${p}timer fin\` ou \`${p}timer off\`.`
        : snap.mode === "end_of_vod"
          ? "⏲️ Minuteur actif : arrêt à la fin du film / de l'épisode."
          : `⏲️ Minuteur actif : arrêt prévu à **${new Date(snap.endsAt).toLocaleTimeString("fr-FR")}**.`;
      await this._reply(message, msg);
      return;
    }

    if (arg === "off" || arg === "0" || arg === "stop") {
      this.automationService.setSleepTimer({ mode: "off" });
      await this._reply(message, "⏲️ Minuteur d'arrêt désactivé.");
      return;
    }
    if (arg === "fin" || arg === "end" || arg === "vod") {
      this.automationService.setSleepTimer({ mode: "end_of_vod" });
      await this._reply(message, "⏲️ Minuteur armé : arrêt automatique à la fin du film / de l'épisode.");
      return;
    }

    const mins = Number.parseInt(arg, 10);
    if (!Number.isFinite(mins) || mins < 1 || mins > 720) {
      await this._reply(message, `⚠️ Précisez une durée entre 1 et 720 minutes, \`fin\` ou \`off\`.`);
      return;
    }
    this.automationService.setSleepTimer({ mode: "minutes", minutes: mins });
    await this._reply(message, `⏲️ Minuteur d'arrêt armé pour **${mins} minute(s)**.`);
  }

  /**
   * !epg [nom_chaine]
   */
  async _cmdEpg(message, query) {
    let channel = null;
    if (query) {
      channel = await this.iptvService.findBestChannel(query);
    } else {
      channel = this.streamManager.getStatus().channel;
    }

    if (!channel) {
      await this._reply(message, "ℹ️ Précisez une chaîne (`!epg canal+`) ou lancez d'abord un flux.");
      return;
    }

    const epg = await this.iptvService.getShortEpg(channel.id, 4);
    if (!epg.listings.length) {
      await this._reply(message, `📅 Aucun guide TV (EPG) disponible pour **${channel.name}**.`);
      return;
    }

    const fmtTime = (iso) => {
      if (!iso) return "";
      const d = new Date(iso);
      return Number.isNaN(d.getTime())
        ? ""
        : d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    };

    const lines = [`📅 **Guide TV — ${channel.name}**`];
    for (const item of epg.listings.slice(0, 4)) {
      const tag = item.isCurrent ? `🔴 **EN COURS (${item.progressPct}%)**` : "⏭️ À suivre";
      const range = item.startIso ? `[${fmtTime(item.startIso)}–${fmtTime(item.stopIso)}]` : "";
      lines.push(`• ${tag} ${range} **${item.title}**`);
    }

    await this._reply(message, lines.join("\n"));
  }

  /**
   * !status
   */
  async _cmdStatus(message) {
    const st = this.streamManager.getStatus();
    const statusBadges = {
      idle: "⚪ Inactif",
      starting: "🟡 Démarrage...",
      running: "🟢 En direct",
      reconnecting: `🟠 Reconnexion (${st.retryCount}/${st.maxAutoRetries})`,
      stopping: "🟡 Arrêt en cours...",
      error: "🔴 Erreur",
    };

    const r = st.webrtc.rates;
    const lines = [
      "📊 **Statut du Streamer IPTV**",
      `• **État :** ${statusBadges[st.status] || st.status}`,
      `• **Chaîne active :** ${st.channel ? `${st.channel.name} *(${st.channel.group})*` : "Aucune"}`,
      `• **Salon vocal :** ${st.voice.channelName ? `${st.voice.channelName} (${st.voice.guildName})` : "Non connecté"}`,
      `• **Qualité configurée :** ${st.quality.resolution} (${st.quality.width}x${st.quality.height}) @ ${st.quality.fps} FPS`,
      `• **Encodage :** ${st.codec} (${st.encoder}/${st.x264Preset}) | Vidéo ${st.quality.bitrateVideo}k | Audio Opus ${st.audioBitrate}k`,
      `• **WebRTC Go Live :** \`${st.webrtc.streamRtcState}\` (ready: \`${st.webrtc.streamReady ? "oui" : "non"}\` | DAVE: \`${st.webrtc.daveReady ? "on" : "off"}\`) | Envoyé: \`${r.vFps} fps\` / \`${r.vKbps} kbps\` / max \`${r.vMaxKB} Ko\``,
      `• **Uptime du stream :** \`${formatUptime(st.uptimeMs)}\``,
      `• **FFmpeg :** PID \`${st.ffmpegPid ?? "N/A"}\` | Mode \`${st.ffmpegMode}\` | FPS réel \`${st.ffmpegStats.fps || 0}\` | Bitrate \`${st.ffmpegStats.bitrate}\` | Vitesse \`${st.ffmpegStats.speed}\` | Frames \`${st.ffmpegStats.frame}\``,
      `• **Mémoire Node.js :** ${formatMemoryUsage()}`,
      `• **Catalogue IPTV en cache :** ${this.iptvService.channels.length} chaînes (${this.config.iptv.mode.toUpperCase()})`,
    ];

    if (st.lastError) {
      lines.push(`• **Dernière erreur :** \`${st.lastError.slice(0, 180)}\``);
    }

    await this._reply(message, lines.join("\n"));
  }

  /**
   * !refresh
   */
  async _cmdRefresh(message) {
    await this._reply(message, "🔄 Rechargement de la liste IPTV en cours...");
    const channels = await this.iptvService.refresh();
    await this._reply(
      message,
      `✅ Playlist IPTV rechargée avec succès : **${channels.length} chaînes** disponibles.`
    );
  }

  /**
   * !help
   */
  async _cmdHelp(message) {
    const p = this._getPrefix();
    const text = [
      "📖 **Commandes du Streamer IPTV Discord** *(réservées aux utilisateurs autorisés)*",
      "",
      `• \`${p}iptv <nom_chaine>\` — Recherche la chaîne IPTV, rejoint votre salon vocal et lance le Go Live.`,
      `• \`${p}twitch <streamer_ou_lien>\` — Diffuse un live Twitch directement dans le vocal.`,
      `• \`${p}yt <recherche_ou_lien>\` — Diffuse une vidéo ou un live YouTube (1080p).`,
      `• \`${p}music\` / \`${p}spotify\` / \`${p}deezer\` / \`${p}ytm <titre_ou_lien>\` — Diffuse de la musique avec écran TV & paroles synchronisées (supporte les playlists Spotify/Deezer).`,
      `• \`${p}url <lien_ou_fichier> [titre]\` — Diffuse une URL directe (.m3u8, .mp4, .mkv…) ou un fichier local.`,
      `• \`${p}search <mot_cle>\` — Liste les chaînes disponibles correspondant au mot-clé.`,
      `• \`${p}pause\` / \`${p}resume\` — Met en pause ou reprend un film/épisode à la seconde exacte.`,
      `• \`${p}seek <MM:SS|+30|-30>\` — Avance ou recule dans un film/épisode VOD.`,
      `• \`${p}next\` — Passe au média suivant (file d'attente ou épisode suivant).`,
      `• \`${p}queue [nom_chaine|clear]\` — Affiche, ajoute ou vide la file d'attente.`,
      `• \`${p}request <titre_ou_lien>\` / \`${p}voteskip\` — Mode Soirée Watch Party (ouvert aux membres du vocal si activé).`,
      `• \`${p}timer <minutes|fin|off>\` — Programme un arrêt automatique (Sleep Timer).`,
      `• \`${p}stop\` / \`${p}leave\` — Coupe le stream ou déconnecte du salon vocal.`,
      `• \`${p}qualite <720p|1080p> <25|30|50|60>\` — Change la résolution et les FPS à la volée.`,
      `• \`${p}codec <H264|VP8>\` — Change le codec vidéo à la volée.`,
      `• \`${p}volume <0-200>\` — Ajuste le volume audio (en %).`,
      `• \`${p}epg [nom_chaine]\` — Affiche le programme TV en cours et à suivre.`,
      `• \`${p}status\` — Affiche la chaîne, qualité, uptime et métriques temps réel.`,
      `• \`${p}refresh\` — Recharge le catalogue IPTV (Xtream / M3U).`,
    ].join("\n");

    await this._reply(message, text);
  }

  /**
   * Envoie une réponse en découpant automatiquement au-delà de 2000 caractères.
   */
  async _reply(message, content) {
    const chunks = splitDiscordMessage(content);
    for (const chunk of chunks) {
      try {
        await message.channel.send(chunk);
      } catch (err) {
        logger.error(`Impossible d'envoyer la réponse Discord : ${err?.message || err}`);
      }
    }
  }
}

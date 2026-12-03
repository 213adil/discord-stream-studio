import EventEmitter from "node:events";
import { createLogger, sanitizeSecrets } from "../utils/logger.js";
import {
  findOwnerVoiceChannel,
  resolveVoiceTarget,
  checkVoicePermissions,
} from "../utils/voiceHelper.js";

const logger = createLogger("Automation");

/**
 * Service d'automatisations intelligentes :
 * - Auto-Stop quand le salon vocal est vide (avec compte à rebours annulé si quelqu'un revient)
 * - Minuteur d'arrêt (Sleep Timer : N minutes ou fin du film/épisode)
 * - Programmation de diffusions à heure précise (Scheduler, unique ou quotidien)
 * - Statut Discord dynamique (Rich Presence / Activité "Regarde <chaîne/film>")
 */
export class AutomationService extends EventEmitter {
  /**
   * @param {{ client: any, config: any, iptvService: import("./iptvService.js").IptvService, streamManager: import("./streamManager.js").StreamManager, stateStore: import("./stateStore.js").StateStore }} deps
   */
  constructor({ client, config, iptvService, streamManager, stateStore }) {
    super();
    this.setMaxListeners(30);
    this.client = client;
    this.config = config;
    this.iptvService = iptvService;
    this.streamManager = streamManager;
    this.stateStore = stateStore;

    this.sleepTimer = {
      active: false,
      mode: "off", // "off" | "minutes" | "end_of_vod"
      endsAt: null,
      minutes: 0,
    };

    this.emptyStop = {
      active: false,
      endsAt: null,
      viewerCount: 0,
    };

    /** @type {Set<string>} IDs des utilisateurs qui regardent activement le Go Live (via STREAM_UPDATE) */
    this._streamWatcherIds = new Set();
    this._audience = {
      totalInVoice: 0,
      watchingCount: 0,
      notWatchingCount: 0,
      watchers: [],
      inVoiceOnly: [],
    };

    this._lastPresenceText = null;
    this._tickInterval = null;
    this._firingScheduleIds = new Set();

    this._onRawBound = (packet) => this._handleRawPacket(packet);
    this._onStatusBound = (st) => this._handleStatusChange(st);
    this._onSettingsBound = () => {
      this._updatePresence(this.streamManager.getStatus());
      this._evaluateEmptyVoice();
      this._emitSnapshot();
    };
    this._onVodFinishedBound = () => this._handleVodFinished();
    this._onSchedulesBound = () => this._emitSnapshot();
  }

  start() {
    this.client?.on?.("raw", this._onRawBound);
    this.streamManager.events.on("status", this._onStatusBound);
    this.streamManager.events.on("vodFinished", this._onVodFinishedBound);
    this.stateStore.on("settings", this._onSettingsBound);
    this.stateStore.on("schedules", this._onSchedulesBound);

    this._tickInterval = setInterval(() => {
      this._tick().catch((err) => {
        logger.debug(`Erreur tick automatisations : ${err.message}`);
      });
    }, 5000);
    this._tickInterval.unref?.();
  }

  stop() {
    if (this._tickInterval) {
      clearInterval(this._tickInterval);
      this._tickInterval = null;
    }
    this.client?.off?.("raw", this._onRawBound);
    this.streamManager.events.off("status", this._onStatusBound);
    this.streamManager.events.off("vodFinished", this._onVodFinishedBound);
    this.stateStore.off("settings", this._onSettingsBound);
    this.stateStore.off("schedules", this._onSchedulesBound);
  }

  getSnapshot() {
    return {
      sleepTimer: { ...this.sleepTimer },
      emptyStop: { ...this.emptyStop },
      audience: { ...this._audience },
      schedules: this.stateStore.getSchedules(),
    };
  }

  _handleRawPacket(packet) {
    if (!packet || !packet.t || !packet.d) return;
    if (packet.t === "STREAM_UPDATE" && Array.isArray(packet.d.viewer_ids)) {
      const selfId = this.client?.user?.id;
      const streamKey = String(packet.d.stream_key || "");
      if (!selfId || !streamKey.endsWith(`:${selfId}`)) return;
      this._streamWatcherIds = new Set(packet.d.viewer_ids.map(String));
      this._evaluateEmptyVoice();
    } else if (packet.t === "STREAM_DELETE") {
      const selfId = this.client?.user?.id;
      const streamKey = String(packet.d.stream_key || "");
      if (selfId && streamKey.endsWith(`:${selfId}`)) {
        this._streamWatcherIds.clear();
        this._evaluateEmptyVoice();
      }
    }
  }

  _emitSnapshot() {
    this.emit("change", this.getSnapshot());
  }

  // --- Sleep Timer ---

  setSleepTimer({ mode = "off", minutes = 0 } = {}) {
    if (mode === "off") {
      this.sleepTimer = { active: false, mode: "off", endsAt: null, minutes: 0 };
      logger.info("Minuteur d'arrêt désactivé.");
      this._emitSnapshot();
      return this.getSnapshot();
    }

    if (mode === "end_of_vod") {
      this.sleepTimer = { active: true, mode: "end_of_vod", endsAt: null, minutes: 0 };
      logger.info("Minuteur d'arrêt armé : arrêt automatique à la fin du film / de l'épisode.");
      this.stateStore.recordEvent({
        type: "timer",
        title: "Minuteur : arrêt en fin de VOD",
        source: "panel",
      });
      this._emitSnapshot();
      return this.getSnapshot();
    }

    const mins = Math.min(720, Math.max(1, Math.round(Number(minutes) || 0)));
    if (!mins) {
      throw new Error("Durée de minuteur invalide (1 à 720 minutes).");
    }

    this.sleepTimer = {
      active: true,
      mode: "minutes",
      endsAt: new Date(Date.now() + mins * 60_000).toISOString(),
      minutes: mins,
    };
    logger.info(`Minuteur d'arrêt armé pour ${mins} minute(s).`);
    this.stateStore.recordEvent({
      type: "timer",
      title: `Minuteur d'arrêt : ${mins} min`,
      source: "panel",
    });
    this._emitSnapshot();
    return this.getSnapshot();
  }

  // --- Voice state listener (Auto-Stop salon vide) ---

  onVoiceStateUpdate() {
    this._evaluateEmptyVoice();
  }

  _computeAudience() {
    const voice = this.streamManager.voiceState;
    if (!voice?.guildId || !voice?.channelId) {
      return { totalInVoice: 0, watchingCount: 0, notWatchingCount: 0, watchers: [], inVoiceOnly: [] };
    }
    const guild = this.client.guilds?.cache?.get(voice.guildId);
    const channel = guild?.channels?.cache?.get(voice.channelId);
    if (!channel || !channel.members) {
      return { totalInVoice: 0, watchingCount: 0, notWatchingCount: 0, watchers: [], inVoiceOnly: [] };
    }

    const selfId = this.client.user?.id;
    const watchers = [];
    const inVoiceOnly = [];

    for (const member of channel.members.values()) {
      if (member.id === selfId) continue;
      const name = member.displayName || member.user?.globalName || member.user?.username || member.id;
      const entry = { id: member.id, name };
      if (this._streamWatcherIds.has(String(member.id))) {
        watchers.push(entry);
      } else {
        inVoiceOnly.push(entry);
      }
    }

    return {
      totalInVoice: watchers.length + inVoiceOnly.length,
      watchingCount: watchers.length,
      notWatchingCount: inVoiceOnly.length,
      watchers,
      inVoiceOnly,
    };
  }

  _evaluateEmptyVoice() {
    const st = this.streamManager.getStatus();
    const isStreamingOrPaused = ["running", "reconnecting", "paused"].includes(st.status);
    if (!isStreamingOrPaused && this._streamWatcherIds.size > 0) {
      this._streamWatcherIds.clear();
    }

    const autoMinutes = Number(this.stateStore.getSettings().autoStopEmptyMinutes || 0);
    const nextAudience = this._computeAudience();
    const viewerCount = nextAudience.totalInVoice;

    const prevSig = JSON.stringify({ a: this._audience, act: this.emptyStop.active });
    this._audience = nextAudience;
    this.emptyStop.viewerCount = viewerCount;

    if (!isStreamingOrPaused || autoMinutes <= 0 || viewerCount > 0) {
      if (this.emptyStop.active) {
        logger.info("Auto-Stop salon vide annulé (spectateur détecté ou stream inactif).");
      }
      this.emptyStop.active = false;
      this.emptyStop.endsAt = null;
    } else if (!this.emptyStop.active) {
      this.emptyStop.active = true;
      this.emptyStop.endsAt = new Date(Date.now() + autoMinutes * 60_000).toISOString();
      logger.info(
        `Salon vocal vide détecté : arrêt automatique prévu dans ${autoMinutes} minute(s).`
      );
    }

    const nextSig = JSON.stringify({ a: this._audience, act: this.emptyStop.active });
    if (prevSig !== nextSig) {
      this._emitSnapshot();
    }
  }

  // --- Statut Discord dynamique ---

  applyPresence(force = false) {
    if (force) {
      this._lastPresenceText = null;
    }
    this._updatePresence(this.streamManager.getStatus());
  }

  _handleStatusChange(status) {
    this._updatePresence(status);
    this._evaluateEmptyVoice();
  }

  _updatePresence(status) {
    const user = this.client?.user;
    if (!user || (typeof user.setPresence !== "function" && typeof user.setActivity !== "function")) {
      return;
    }

    const settings = this.stateStore.getSettings();
    const enabled = settings.discordPresence !== false;
    const idleStatus = ["online", "idle", "dnd", "invisible"].includes(settings.discordIdleStatus)
      ? settings.discordIdleStatus
      : "online";

    let nextText = "";
    let nextType = "WATCHING";
    const isActiveStream =
      enabled &&
      Boolean(status?.channel?.name) &&
      ["running", "starting", "reconnecting", "paused"].includes(status?.status);

    if (isActiveStream) {
      if (status.channel.isMusic || status.channel.type === "music") {
        nextType = "LISTENING";
      }
      if (status.status === "paused") {
        nextText = `⏸ ${status.channel.name}`.slice(0, 120);
      } else {
        nextText = status.channel.name.slice(0, 120);
      }
    } else if (settings.discordIdleActivityText) {
      nextText = String(settings.discordIdleActivityText).trim().slice(0, 120);
      nextType = ["WATCHING", "LISTENING", "PLAYING", "COMPETING"].includes(settings.discordIdleActivityType)
        ? settings.discordIdleActivityType
        : "WATCHING";
    }

    const sig = `${idleStatus}|${nextType}|${nextText}`;
    if (sig === this._lastPresenceText) return;
    this._lastPresenceText = sig;

    try {
      if (typeof user.setPresence === "function") {
        user.setPresence({
          status: idleStatus,
          activities: nextText ? [{ name: nextText, type: nextType }] : [],
        });
      } else {
        if (typeof user.setStatus === "function") {
          user.setStatus(idleStatus);
        }
        if (nextText) {
          user.setActivity(nextText, { type: nextType });
        } else {
          user.setActivity(null);
        }
      }
    } catch (err) {
      logger.debug(`Impossible de mettre à jour le statut Discord : ${err.message}`);
    }
  }

  // --- Fin de VOD (Sleep Timer mode end_of_vod) ---

  async _handleVodFinished() {
    if (!this.sleepTimer.active || this.sleepTimer.mode !== "end_of_vod") return;

    this.sleepTimer = { active: false, mode: "off", endsAt: null, minutes: 0 };
    this._emitSnapshot();
    logger.info("Minuteur fin de VOD déclenché : déconnexion propre du salon vocal.");
    this.stateStore.recordEvent({
      type: "timer",
      title: "Minuteur fin de VOD déclenché",
      details: "Stream terminé et déconnexion vocale effectuée",
      source: "auto",
    });
    await this.streamManager.leaveVoice().catch(() => {});
  }

  // --- Boucle périodique (5s) : Sleep Timer, Auto-Stop salon vide & Scheduler ---

  async _tick() {
    const now = Date.now();

    // 1. Vérification Sleep Timer (en minutes)
    if (this.sleepTimer.active && this.sleepTimer.mode === "minutes" && this.sleepTimer.endsAt) {
      if (now >= new Date(this.sleepTimer.endsAt).getTime()) {
        const mins = this.sleepTimer.minutes;
        this.sleepTimer = { active: false, mode: "off", endsAt: null, minutes: 0 };
        this._emitSnapshot();
        logger.info(`Minuteur d'arrêt (${mins} min) expiré : arrêt du stream et déconnexion vocale.`);
        this.stateStore.recordEvent({
          type: "timer",
          title: `Minuteur expiré (${mins} min)`,
          details: "Stream arrêté automatiquement",
          source: "auto",
        });
        await this.streamManager.leaveVoice().catch(() => {});
      }
    }

    // 2. Vérification Auto-Stop salon vide
    this._evaluateEmptyVoice();
    if (this.emptyStop.active && this.emptyStop.endsAt) {
      if (now >= new Date(this.emptyStop.endsAt).getTime()) {
        this.emptyStop.active = false;
        this.emptyStop.endsAt = null;
        this._emitSnapshot();
        logger.info("Auto-Stop : salon vocal resté vide, arrêt propre et déconnexion.");
        this.stateStore.recordEvent({
          type: "autostop",
          title: "Auto-Stop : salon vocal vide",
          details: "Aucun spectateur dans le vocal, diffusion coupée",
          source: "auto",
        });
        await this.streamManager.leaveVoice().catch(() => {});
      }
    }

    // 3. Vérification des programmations (Scheduler)
    const schedules = this.stateStore.getSchedules();
    for (const sch of schedules) {
      if (!sch.enabled) continue;
      if (this._firingScheduleIds.has(sch.id)) continue;

      const runAt = new Date(sch.runAtIso).getTime();
      if (!Number.isFinite(runAt) || now < runAt) continue;

      // Ignore les programmations expirées depuis plus de 15 minutes (ex: PC éteint)
      if (now - runAt > 15 * 60_000) {
        if (sch.repeatDaily) {
          const nextDate = new Date(runAt);
          while (nextDate.getTime() <= now) {
            nextDate.setDate(nextDate.getDate() + 1);
          }
          this.stateStore.updateSchedule(sch.id, { runAtIso: nextDate.toISOString() });
        } else {
          this.stateStore.updateSchedule(sch.id, { enabled: false });
        }
        continue;
      }

      this._firingScheduleIds.add(sch.id);
      this._executeSchedule(sch)
        .catch((err) => {
          logger.error(`Erreur programmation "${sch.label}" : ${sanitizeSecrets(err.message)}`);
        })
        .finally(() => {
          this._firingScheduleIds.delete(sch.id);
        });
    }
  }

  async _executeSchedule(sch) {
    logger.info(`Déclenchement de la programmation "${sch.label}" (${sch.channelName || sch.customUrl})...`);

    // Mise à jour immédiate (prochaine occurrence si quotidien, sinon désactivée)
    if (sch.repeatDaily) {
      const next = new Date(sch.runAtIso);
      next.setDate(next.getDate() + 1);
      this.stateStore.updateSchedule(sch.id, {
        runAtIso: next.toISOString(),
        lastRunAt: new Date().toISOString(),
      });
    } else {
      this.stateStore.updateSchedule(sch.id, {
        enabled: false,
        lastRunAt: new Date().toISOString(),
      });
    }

    // Résolution du salon vocal cible
    let voiceTarget = null;
    if (sch.guildId && sch.voiceChannelId) {
      voiceTarget = await resolveVoiceTarget(this.client, sch.guildId, sch.voiceChannelId);
    }
    if (!voiceTarget) {
      voiceTarget = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId);
    }

    if (!voiceTarget) {
      logger.warn(`Programmation "${sch.label}" ignorée : aucun salon vocal cible disponible.`);
      this.stateStore.recordEvent({
        type: "schedule",
        title: `Programmation ignorée : ${sch.label}`,
        details: "Aucun salon vocal détecté au moment du lancement",
        source: "auto",
      });
      return;
    }

    const permCheck = checkVoicePermissions(voiceTarget.channel, this.client.user);
    if (!permCheck.ok) {
      logger.warn(`Programmation "${sch.label}" refusée : permissions vocales manquantes.`);
      return;
    }

    if (sch.channelType === "custom" && sch.customUrl) {
      await this.streamManager.startCustomUrl(voiceTarget, {
        url: sch.customUrl,
        title: sch.channelName || sch.label,
      });
    } else {
      let playable = null;
      if (sch.channelId) {
        playable = await this.iptvService.findItemById(sch.channelType || "live", sch.channelId);
      }
      if (!playable && sch.channelName) {
        playable = await this.iptvService.findBestChannel(sch.channelName);
      }
      if (!playable) {
        logger.warn(`Programmation "${sch.label}" : chaîne "${sch.channelName}" introuvable.`);
        this.stateStore.recordEvent({
          type: "schedule",
          title: `Programmation échouée : ${sch.label}`,
          details: `Chaîne "${sch.channelName}" introuvable`,
          source: "auto",
        });
        return;
      }

      const fallbacks =
        playable.type === "live"
          ? await this.iptvService.getFallbackCandidates(playable, 3)
          : [];
      await this.streamManager.startChannel(voiceTarget, playable, { fallbackCandidates: fallbacks });
    }

    this.stateStore.recordEvent({
      type: "schedule",
      title: `Diffusion programmée lancée : ${sch.channelName || sch.label}`,
      details: `${voiceTarget.guild.name} · ${voiceTarget.channel.name}`,
      source: "auto",
    });
  }
}

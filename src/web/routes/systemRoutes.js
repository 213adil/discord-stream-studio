import { createLogger, clearRecentLogs } from "../../utils/logger.js";
import { hasEmbeddedCredentials, safeDecodeUriComponent } from "../../utils/urlSecurity.js";

const logger = createLogger("WebPanel:System");

/**
 * Routes système et état : télécommande Wi-Fi/QR, stats Wrapped, export/import backup,
 * détection GPU, profil Discord, playlists, historique, automatisations, télémétrie, paramètres, accès et logs.
 */
export async function handleSystemRoutes({ req, res, urlObj, pathname, method }) {
    // --- 📱 TÉLÉCOMMANDE SMARTPHONE (Wi-Fi local + QR Code) ---
    if (pathname === "/api/network/remote" && method === "GET") {
      return this._sendJson(res, 200, this.getNetworkAccessInfo());
    }

    if (pathname === "/api/network/remote" && method === "POST") {
      const body = await this._readJsonBody(req);
      const enabled = Boolean(body.enabled);
      this.stateStore.updateSettings({ lanAccessEnabled: enabled });
      const nextHost = enabled ? "0.0.0.0" : "127.0.0.1";
      this.stateStore.recordEvent({
        type: "network",
        title: enabled ? "Télécommande Wi-Fi local (Smartphone) activée" : "Accès limité à localhost (127.0.0.1)",
        source: "panel",
      });
      const info = { ...this.getNetworkAccessInfo(), lanEnabled: enabled, boundHost: nextHost };
      this._sendJson(res, 200, { ok: true, ...info });
      setTimeout(() => {
        this._rebindHost(nextHost).catch((err) => {
          logger.error(`Erreur changement d'interface réseau (${nextHost}) : ${err.message}`);
        });
      }, 90);
      return;
    }

    // --- 📊 STATISTIQUES (« Wrapped » perso) ---
    if (pathname === "/api/stats" && method === "GET") {
      return this._sendJson(res, 200, this.stateStore.getStatsSnapshot());
    }

    if (pathname === "/api/stats/reset" && method === "POST") {
      const stats = this.stateStore.resetStats();
      this.stateStore.recordEvent({
        type: "stats",
        title: "Statistiques réinitialisées",
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, stats });
    }

    // --- 💾 SAUVEGARDE / EXPORT & IMPORT (.json sans secrets) ---
    if (pathname === "/api/backup/export" && method === "GET") {
      const backup = this.stateStore.exportBackup();
      const dateStr = new Date().toISOString().slice(0, 10);
      const body = JSON.stringify(backup, null, 2);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="discord-iptv-backup-${dateStr}.json"`,
        "Cache-Control": "no-store",
      });
      res.end(body);
      return;
    }

    if (pathname === "/api/backup/import" && method === "POST") {
      const body = await this._readJsonBody(req, 5 * 1024 * 1024);
      const result = this.stateStore.importBackup(body);
      this.stateStore.recordEvent({
        type: "backup",
        title: "Sauvegarde restaurée",
        details: result.restored.join(" · "),
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, restored: result.restored });
    }

    // --- Détection GPU Matériel (NVENC / QSV / AMF / VAAPI) ---
    if (pathname === "/api/gpu/detect" && method === "GET") {
      const force = urlObj.searchParams.get("force") === "1";
      const result = await this.streamManager.detectHardwareEncoders(force);
      return this._sendJson(res, 200, { ok: true, ...result });
    }

    // --- Personnalisation du Profil Discord (Compte / Token) ---
    if (pathname === "/api/discord-profile" && method === "GET") {
      const user = this.client.user;
      const saved = this.stateStore.getSettings();
      const guilds = [];
      if (this.client.guilds?.cache) {
        for (const g of this.client.guilds.cache.values()) {
          guilds.push({
            id: g.id,
            name: g.name,
            nickname: g.members?.me?.nickname || "",
          });
        }
      }
      guilds.sort((a, b) => a.name.localeCompare(b.name));

      const avatarUrl =
        typeof user?.displayAvatarURL === "function"
          ? user.displayAvatarURL({ format: "png", size: 256 })
          : null;
      const bannerUrl =
        typeof user?.bannerURL === "function"
          ? user.bannerURL({ format: "png", size: 600 })
          : null;

      return this._sendJson(res, 200, {
        online: Boolean(user),
        id: user?.id || "",
        username: user?.username || "",
        globalName: user?.globalName || "",
        bio: user?.bio || "",
        pronouns: user?.pronouns || "",
        avatarUrl,
        bannerUrl,
        status: saved.discordIdleStatus || "online",
        idleActivityType: saved.discordIdleActivityType || "WATCHING",
        idleActivityText: saved.discordIdleActivityText || "",
        guilds,
      });
    }

    if (pathname === "/api/discord-profile" && method === "POST") {
      const user = this.client.user;
      if (!user) {
        return this._sendJson(res, 503, { error: "Le compte Discord n'est pas encore connecté." });
      }
      const body = await this._readJsonBody(req, 8 * 1024 * 1024);
      const updatedFields = [];

      if (typeof body.globalName === "string") {
        const val = body.globalName.trim().slice(0, 32);
        if (val !== (user.globalName || "")) {
          await user.setGlobalName(val || null);
          updatedFields.push("Nom d'affichage");
        }
      }

      if (typeof body.bio === "string") {
        const val = body.bio.trim().slice(0, 190);
        if (val !== (user.bio || "")) {
          await user.setAboutMe(val || null);
          updatedFields.push("Bio");
        }
      }

      if (typeof body.pronouns === "string") {
        const val = body.pronouns.trim().slice(0, 40);
        if (val !== (user.pronouns || "")) {
          await user.setPronouns(val);
          updatedFields.push("Pronoms");
        }
      }

      if (body.removeAvatar) {
        await user.setAvatar(null);
        updatedFields.push("Avatar supprimé");
      } else if (typeof body.avatar === "string" && body.avatar.trim()) {
        await user.setAvatar(body.avatar.trim());
        updatedFields.push("Avatar");
      }

      if (body.removeBanner) {
        await user.setBanner(null);
        updatedFields.push("Bannière supprimée");
      } else if (typeof body.banner === "string" && body.banner.trim()) {
        await user.setBanner(body.banner.trim());
        updatedFields.push("Bannière");
      }

      if (body.guildId && typeof body.nickname === "string") {
        const guild = this.client.guilds?.cache?.get(String(body.guildId));
        if (guild?.members?.me) {
          await guild.members.me.setNickname(body.nickname.trim().slice(0, 32) || null);
          updatedFields.push(`Surnom (${guild.name})`);
        }
      }

      const presencePatch = {};
      if (typeof body.status === "string" && ["online", "idle", "dnd", "invisible"].includes(body.status)) {
        presencePatch.discordIdleStatus = body.status;
      }
      if (
        typeof body.idleActivityType === "string" &&
        ["WATCHING", "LISTENING", "PLAYING", "COMPETING"].includes(body.idleActivityType)
      ) {
        presencePatch.discordIdleActivityType = body.idleActivityType;
      }
      if (typeof body.idleActivityText === "string") {
        presencePatch.discordIdleActivityText = body.idleActivityText.trim().slice(0, 120);
      }
      if (Object.keys(presencePatch).length > 0) {
        this.stateStore.updateSettings(presencePatch);
        updatedFields.push("Statut / Activité");
      }

      this.stateStore.recordEvent({
        type: "profile",
        title: "Profil Discord du compte modifié",
        details: updatedFields.join(" · ") || "Mis à jour",
        source: "panel",
      });

      return this._sendJson(res, 200, {
        ok: true,
        updatedFields,
        bot: await this._getBotProfile(),
      });
    }

    // --- Playlists Personnalisées Sauvegardées ---
    if (pathname === "/api/playlists" && method === "GET") {
      return this._sendJson(res, 200, { playlists: this.stateStore.getSavedPlaylists() });
    }

    if (pathname === "/api/playlists" && method === "POST") {
      const body = await this._readJsonBody(req);
      let items = Array.isArray(body.items) ? body.items : null;
      if (!items) {
        items = [];
        const cur = this.streamManager.getStatus().channel;
        if (cur && body.includeCurrent !== false) {
          const candidateUrl = cur.sourceUrl || "";
          items.push({
            type: cur.type || "live",
            id: cur.id,
            seriesId: cur.seriesId || undefined,
            name: cur.name,
            group: cur.group || "",
            logo: cur.logo || "",
            url: candidateUrl && !hasEmbeddedCredentials(candidateUrl) ? candidateUrl : "",
            track: cur.musicMeta
              ? {
                  id: cur.id,
                  provider: cur.musicMeta.provider,
                  title: cur.musicMeta.title,
                  artist: cur.musicMeta.artist,
                  album: cur.musicMeta.album,
                  cover: cur.musicMeta.coverUrl,
                  durationSec: cur.durationSec,
                  videoId: cur.musicMeta.videoId,
                  url: cur.sourceUrl,
                }
              : null,
          });
        }
        items.push(...this.streamManager.getQueue());
      }
      const playlists = this.stateStore.savePlaylist({ name: body.name, items });
      this.stateStore.recordEvent({
        type: "playlist",
        title: `Playlist sauvegardée : ${body.name}`,
        details: `${items.length} élément(s)`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, playlists });
    }

    if (pathname.startsWith("/api/playlists/") && pathname.endsWith("/play") && method === "POST") {
      const id = safeDecodeUriComponent(
        pathname.slice("/api/playlists/".length, -"/play".length)
      );
      const body = await this._readJsonBody(req);
      const pl = this.stateStore.getSavedPlaylistById(id);
      if (!pl || !pl.items?.length) {
        return this._sendJson(res, 404, { error: "Playlist introuvable ou vide." });
      }
      const voiceTarget = await this._resolvePanelVoiceTarget(body.guildId, body.channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }

      const items = [...pl.items];
      if (body.shuffle) {
        for (let i = items.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [items[i], items[j]] = [items[j], items[i]];
        }
      }

      this.streamManager.clearQueue();
      for (const item of items) {
        this.streamManager.enqueue(item);
      }
      const result = await this.streamManager.playNext(voiceTarget.target);
      this.stateStore.recordEvent({
        type: "playlist",
        title: `Playlist lancée : ${pl.name}${body.shuffle ? " (Aléatoire)" : ""}`,
        details: `${items.length} élément(s)`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(result.status),
        queue: this.streamManager.getQueue(),
      });
    }

    if (pathname.startsWith("/api/playlists/") && method === "DELETE") {
      const id = safeDecodeUriComponent(pathname.slice("/api/playlists/".length));
      const playlists = this.stateStore.deleteSavedPlaylist(id);
      return this._sendJson(res, 200, { ok: true, playlists });
    }

    // --- Historique « Continuer la lecture / Récents » ---
    if (pathname === "/api/history" && method === "GET") {
      return this._sendJson(res, 200, { history: this.stateStore.getHistory() });
    }

    if (pathname === "/api/history/clear" && method === "POST") {
      return this._sendJson(res, 200, { ok: true, history: this.stateStore.clearHistory() });
    }

    if (pathname.startsWith("/api/history/") && method === "DELETE") {
      const key = safeDecodeUriComponent(pathname.slice("/api/history/".length));
      return this._sendJson(res, 200, { ok: true, history: this.stateStore.removeHistory(key) });
    }

    // --- Automatisations (Sleep Timer & Programmation / Scheduler) ---
    if (pathname === "/api/automation" && method === "GET") {
      return this._sendJson(
        res,
        200,
        this.automationService
          ? this.automationService.getSnapshot()
          : { sleepTimer: { active: false, mode: "off" }, emptyStop: { active: false, viewerCount: 0 }, schedules: this.stateStore.getSchedules() }
      );
    }

    if (pathname === "/api/sleep-timer" && method === "POST") {
      const body = await this._readJsonBody(req);
      if (!this.automationService) {
        return this._sendJson(res, 503, { error: "Service d'automatisation indisponible." });
      }
      const snap = this.automationService.setSleepTimer({
        mode: body.mode || "off",
        minutes: body.minutes || 0,
      });
      return this._sendJson(res, 200, { ok: true, automation: snap });
    }

    if (pathname === "/api/schedules" && method === "POST") {
      const body = await this._readJsonBody(req);
      if (!body.runAtIso || Number.isNaN(new Date(body.runAtIso).getTime())) {
        return this._sendJson(res, 400, { error: "Date/heure de programmation invalide." });
      }
      if (!body.channelName && !body.customUrl) {
        return this._sendJson(res, 400, { error: "Précisez une chaîne ou une URL à programmer." });
      }
      const sch = this.stateStore.addSchedule(body);
      this.stateStore.recordEvent({
        type: "schedule",
        title: `Programmation ajoutée : ${sch.channelName || sch.label}`,
        details: `${new Date(sch.runAtIso).toLocaleString("fr-FR")}${sch.repeatDaily ? " (Quotidien)" : ""}`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        schedule: sch,
        automation: this.automationService?.getSnapshot() || null,
      });
    }

    if (pathname.startsWith("/api/schedules/") && method === "DELETE") {
      const id = safeDecodeUriComponent(pathname.slice("/api/schedules/".length));
      this.stateStore.removeSchedule(id);
      return this._sendJson(res, 200, {
        ok: true,
        automation: this.automationService?.getSnapshot() || null,
      });
    }

    // --- Monitoring / Télémétrie historique ---
    if (pathname === "/api/telemetry" && method === "GET") {
      return this._sendJson(res, 200, { history: this.streamManager.getTelemetryHistory() });
    }

    if (pathname === "/api/settings" && method === "POST") {
      const body = await this._readJsonBody(req);

      const persistedPatch = {};
      if (typeof body.botName === "string") {
        persistedPatch.botName = body.botName.trim().slice(0, 40);
      }
      if (typeof body.prefix === "string" && body.prefix.trim().length > 0) {
        persistedPatch.prefix = body.prefix.trim().slice(0, 5);
      }
      if (body.volume !== undefined) {
        persistedPatch.volume = Math.min(200, Math.max(0, Math.round(Number(body.volume) || 100)));
      }
      if (typeof body.vodAudioLang === "string") {
        persistedPatch.vodAudioLang = body.vodAudioLang.toLowerCase().trim() || "fr";
      }
      if (typeof body.vodSubtitleLang === "string") {
        persistedPatch.vodSubtitleLang = body.vodSubtitleLang.toLowerCase().trim() || "off";
      }
      if (typeof body.autoNextEpisode === "boolean") {
        persistedPatch.autoNextEpisode = body.autoNextEpisode;
      }
      if (typeof body.autoNextYoutube === "boolean") {
        persistedPatch.autoNextYoutube = body.autoNextYoutube;
      }
      if (typeof body.autoMusicRadio === "boolean") {
        persistedPatch.autoMusicRadio = body.autoMusicRadio;
      }
      if (typeof body.musicLyrics === "boolean") {
        persistedPatch.musicLyrics = body.musicLyrics;
      }
      if (typeof body.musicAudioOnly === "boolean") {
        persistedPatch.musicAudioOnly = body.musicAudioOnly;
      }
      if (typeof body.autoSportFps === "boolean") {
        persistedPatch.autoSportFps = body.autoSportFps;
      }
      if (typeof body.autoGamingFps === "boolean") {
        persistedPatch.autoGamingFps = body.autoGamingFps;
      }
      if (typeof body.pauseIntermissionScreen === "boolean") {
        persistedPatch.pauseIntermissionScreen = body.pauseIntermissionScreen;
      }
      if (typeof body.autoFreezeFallback === "boolean") {
        persistedPatch.autoFreezeFallback = body.autoFreezeFallback;
      }
      if (typeof body.uiTheme === "string" && ["default", "oled", "cinema", "neon"].includes(body.uiTheme)) {
        persistedPatch.uiTheme = body.uiTheme;
      }
      if (typeof body.watchPartyEnabled === "boolean") {
        persistedPatch.watchPartyEnabled = body.watchPartyEnabled;
      }
      if (body.autoStopEmptyMinutes !== undefined) {
        persistedPatch.autoStopEmptyMinutes = Math.min(
          120,
          Math.max(0, Math.round(Number(body.autoStopEmptyMinutes) || 0))
        );
      }
      if (typeof body.discordPresence === "boolean") {
        persistedPatch.discordPresence = body.discordPresence;
      }
      if (body.logoMask && typeof body.logoMask === "object") {
        persistedPatch.logoMask = body.logoMask;
      }
      if (body.screenText && typeof body.screenText === "object") {
        persistedPatch.screenText = body.screenText;
      }
      if (Object.keys(persistedPatch).length > 0) {
        this.stateStore.updateSettings(persistedPatch);
      }

      const { restarted } = await this.streamManager.applyStreamSettings({
        resolution: body.resolution,
        fps: body.fps,
        bitrateVideo: body.bitrateVideo,
        audioBitrate: body.audioBitrate,
        x264Preset: body.x264Preset,
        videoCodec: body.videoCodec,
        videoEncoder: body.videoEncoder,
        streamPreview: body.streamPreview,
        stopLeavesVoice: body.stopLeavesVoice,
        viewerBufferMs: body.viewerBufferMs,
        volume: body.volume,
        vodAudioLang: body.vodAudioLang,
        vodSubtitleLang: body.vodSubtitleLang,
        autoNextEpisode: body.autoNextEpisode,
        autoNextYoutube: body.autoNextYoutube,
        autoMusicRadio: body.autoMusicRadio,
        musicLyrics: body.musicLyrics,
        musicAudioOnly: body.musicAudioOnly,
        autoSportFps: body.autoSportFps,
        autoGamingFps: body.autoGamingFps,
        pauseIntermissionScreen: body.pauseIntermissionScreen,
        autoFreezeFallback: body.autoFreezeFallback,
        logoMask: body.logoMask,
        screenText: body.screenText,
      });

      this.stateStore.recordEvent({
        type: "settings",
        title: "Paramètres mis à jour",
        details: `${this.streamManager.quality.resolution} @ ${this.streamManager.quality.fps}fps · ${this.streamManager.quality.bitrateVideo}kb/s · ${this.streamManager.videoCodec}`,
        source: "panel",
      });

      return this._sendJson(res, 200, {
        ok: true,
        restarted,
        settings: this._getEffectiveSettings(),
        status: this._enrichStatus(this.streamManager.getStatus()),
        bot: await this._getBotProfile(),
      });
    }

    if (pathname === "/api/access" && method === "POST") {
      const body = await this._readJsonBody(req);
      const list = this.stateStore.addAccess({
        id: body.id,
        label: body.label,
        role: body.role,
      });
      this.stateStore.recordEvent({
        type: "access",
        title: `Accès accordé à ${body.id}`,
        details: `Rôle : ${body.role === "admin" ? "Admin" : "Utilisateur"}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, accessList: list });
    }

    if (pathname.startsWith("/api/access/") && method === "DELETE") {
      const targetId = safeDecodeUriComponent(pathname.slice("/api/access/".length));
      const list = this.stateStore.removeAccess(targetId);
      this.stateStore.recordEvent({
        type: "access",
        title: `Accès retiré : ${targetId}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, accessList: list });
    }

    if (pathname === "/api/quick-deck" && method === "GET") {
      return this._sendJson(res, 200, { quickDeck: this.stateStore.getQuickDeck() });
    }

    if (pathname === "/api/quick-deck" && method === "POST") {
      const body = await this._readJsonBody(req);
      const quickDeck = this.stateStore.saveQuickDeckItem(body);
      return this._sendJson(res, 200, { ok: true, quickDeck });
    }

    if (pathname.startsWith("/api/quick-deck/") && method === "DELETE") {
      const id = safeDecodeUriComponent(pathname.slice("/api/quick-deck/".length));
      const quickDeck = this.stateStore.removeQuickDeckItem(id);
      return this._sendJson(res, 200, { ok: true, quickDeck });
    }

    if (pathname === "/api/logs/clear" && method === "POST") {
      clearRecentLogs();
      return this._sendJson(res, 200, { ok: true });
    }
  return false;
}

import { getRecentLogs } from "../../utils/logger.js";
import { assertSafeOutboundUrl, safeDecodeUriComponent } from "../../utils/urlSecurity.js";

/**
 * Routes IPTV : profils multi-sources, bootstrap initial, catalogue Live/VOD/Séries,
 * détails séries, EPG, reprises VOD, rafraîchissement et favoris.
 */
export async function handleIptvRoutes({ req, res, urlObj, pathname, method }) {
    // --- PROFILS MULTI-SOURCES IPTV ---
    if (pathname === "/api/iptv-profiles" && method === "GET") {
      return this._sendJson(res, 200, {
        profiles: this.stateStore.getIptvProfiles(),
        iptvMode: this.config.iptv.mode,
      });
    }

    if (pathname === "/api/iptv-profiles" && method === "POST") {
      const body = await this._readJsonBody(req);
      if (body.mode === "m3u" && body.m3uUrl) {
        await assertSafeOutboundUrl(body.m3uUrl, { allowPrivateLan: true });
      } else if (body.xtreamHost) {
        await assertSafeOutboundUrl(body.xtreamHost, { allowPrivateLan: true });
      }
      const profiles = this.stateStore.addIptvProfile(body);
      this.stateStore.recordEvent({
        type: "iptv",
        title: `Source IPTV ajoutée : ${body.name}`,
        details: body.mode === "m3u" ? "Playlist M3U" : `Xtream · ${body.xtreamHost}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, profiles });
    }

    if (pathname.startsWith("/api/iptv-profiles/") && pathname.endsWith("/activate") && method === "POST") {
      const id = safeDecodeUriComponent(
        pathname.slice("/api/iptv-profiles/".length, -"/activate".length)
      );
      let result;
      if (id === "default") {
        this.stateStore.setActiveIptvProfile(null);
        result = await this.iptvService.applySourceConfig(null);
        this.stateStore.recordEvent({
          type: "iptv",
          title: "Source IPTV basculée sur la config .env",
          details: `${result.channelsCount} chaînes chargées`,
          source: "panel",
        });
      } else {
        const profile = this.stateStore.getIptvProfileById(id);
        if (!profile) {
          return this._sendJson(res, 404, { error: "Profil IPTV introuvable." });
        }
        result = await this.iptvService.applySourceConfig(profile);
        this.stateStore.setActiveIptvProfile(profile.id);
        this.stateStore.recordEvent({
          type: "iptv",
          title: `Source IPTV activée : ${profile.name}`,
          details: `${result.channelsCount} chaînes chargées`,
          source: "panel",
        });
      }
      return this._sendJson(res, 200, {
        ok: true,
        profiles: this.stateStore.getIptvProfiles(),
        counts: this.iptvService.getCounts(),
        subscription: result.subscription,
      });
    }

    if (pathname.startsWith("/api/iptv-profiles/") && method === "DELETE") {
      const id = safeDecodeUriComponent(pathname.slice("/api/iptv-profiles/".length));
      const profiles = this.stateStore.removeIptvProfile(id);
      return this._sendJson(res, 200, { ok: true, profiles });
    }

    if (pathname === "/api/bootstrap" && method === "GET") {
      const [bot, voice, subscription] = await Promise.all([
        this._getBotProfile(),
        this._getVoiceSnapshot(),
        this.iptvService.getAccountInfo(false),
      ]);

      // Assure que les chaînes live sont chargées (sans bloquer si erreur)
      await this.iptvService.getChannels().catch(() => []);

      return this._sendJson(res, 200, {
        bot,
        status: this._enrichStatus(this.streamManager.getStatus()),
        voice,
        subscription,
        counts: this.iptvService.getCounts(),
        iptvMode: this.config.iptv.mode,
        favorites: this.stateStore.getFavorites(),
        history: this.stateStore.getHistory(),
        queue: this.streamManager.getQueue(),
        automation: this.automationService
          ? this.automationService.getSnapshot()
          : { sleepTimer: { active: false, mode: "off" }, emptyStop: { active: false, viewerCount: 0 }, schedules: this.stateStore.getSchedules() },
        telemetryHistory: this.streamManager.getTelemetryHistory(),
        auth: this.authService?.getPublicInfo() || { enabled: false, username: "admin", hasPassword: false },
        iptvProfiles: this.stateStore.getIptvProfiles(),
        savedPlaylists: this.stateStore.getSavedPlaylists(),
        quickDeck: this.stateStore.getQuickDeck(),
        recorder: this.recorderService ? this.recorderService.getStatus() : { recording: false },
        mediaAccounts: this.stateStore.getMediaAccounts({ includeSecrets: false }),
        mediaFavorites: {
          twitch: this.stateStore.getMediaFavorites("twitch"),
          youtube: this.stateStore.getMediaFavorites("youtube"),
          kick: this.stateStore.getMediaFavorites("kick"),
        },
        accessList: this.stateStore.getAccessList(),
        settings: this._getEffectiveSettings(),
        events: this.stateStore.getEvents(),
        logs: getRecentLogs(200),
      });
    }

    if (pathname === "/api/catalog" && method === "GET") {
      const type = urlObj.searchParams.get("type") || "live";
      const q = urlObj.searchParams.get("q") || "";
      const category = urlObj.searchParams.get("category") || "";
      const favoritesOnly = urlObj.searchParams.get("favoritesOnly") === "1";
      const offset = Number.parseInt(urlObj.searchParams.get("offset") || "0", 10) || 0;
      const limit = Number.parseInt(urlObj.searchParams.get("limit") || "60", 10) || 60;
      const favoritesSet = new Set(this.stateStore.getFavorites());

      const result = await this.iptvService.queryCatalog({
        type,
        q,
        category,
        favoritesSet,
        favoritesOnly,
        offset,
        limit,
      });
      return this._sendJson(res, 200, result);
    }

    if (pathname.startsWith("/api/series/") && method === "GET") {
      const seriesId = safeDecodeUriComponent(pathname.slice("/api/series/".length));
      const info = await this.iptvService.getSeriesInfo(seriesId);
      return this._sendJson(res, 200, info);
    }

    if (pathname.startsWith("/api/epg/") && method === "GET") {
      const streamId = safeDecodeUriComponent(pathname.slice("/api/epg/".length));
      const epg = await this.iptvService.getShortEpg(streamId, 6);
      return this._sendJson(res, 200, epg);
    }

    if (pathname === "/api/resume" && method === "GET") {
      return this._sendJson(res, 200, { resumePositions: this.stateStore.getAllResumePositions() });
    }

    if (pathname === "/api/catalog/refresh" && method === "POST") {
      const channels = await this.iptvService.refresh();
      this.stateStore.recordEvent({
        type: "refresh",
        title: "Catalogue IPTV rechargé",
        details: `${channels.length} chaînes live chargées`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        counts: this.iptvService.getCounts(),
      });
    }

    if (pathname === "/api/subscription/refresh" && method === "POST") {
      const subscription = await this.iptvService.getAccountInfo(true);
      return this._sendJson(res, 200, { ok: true, subscription });
    }

    if (pathname === "/api/favorites/toggle" && method === "POST") {
      const body = await this._readJsonBody(req);
      const result = this.stateStore.toggleFavorite(body.key);
      return this._sendJson(res, 200, result);
    }
  return false;
}

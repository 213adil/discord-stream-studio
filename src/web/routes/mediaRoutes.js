import { assertSafeOutboundUrl } from "../../utils/urlSecurity.js";

/**
 * Routes médias externes : Twitch, YouTube, Musique (Spotify/Deezer/YT Music/SoundCloud),
 * Radios FM, ARTE.tv, Animes (IPTV + Officiels), Kick, Clips Rapides et comptes liés.
 */
export async function handleMediaRoutes({ req, res, urlObj, pathname, method }) {
    // --- TWITCH, YOUTUBE & MUSIQUE (SPOTIFY / DEEZER / YT MUSIC) ---
    if (pathname === "/api/media/twitch" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const category = urlObj.searchParams.get("category") || "";
      const view = urlObj.searchParams.get("view") || "browse"; // "browse" | "favorites" | "history" | "following"
      if (view === "favorites") {
        return this._sendJson(res, 200, { channels: this.stateStore.getMediaFavorites("twitch"), view });
      }
      if (view === "history") {
        return this._sendJson(res, 200, { channels: this.stateStore.getMediaHistory("twitch"), view });
      }
      if (view === "following") {
        const channels = await this.mediaProviders.getTwitchFollowedLive();
        return this._sendJson(res, 200, { channels, view });
      }
      if (!q && category) {
        const channels = await this.mediaProviders.getTwitchStreamsByCategory(category, 24, "FR");
        return this._sendJson(res, 200, { query: "", category, channels, view });
      }
      const data = await this.mediaProviders.searchTwitch(q);
      return this._sendJson(res, 200, { ...data, category, view });
    }

    if (pathname === "/api/media/youtube" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const view = urlObj.searchParams.get("view") || "browse";
      if (view === "favorites") {
        return this._sendJson(res, 200, {
          channels: this.stateStore.getMediaFavorites("youtube"),
          videos: [],
          view,
        });
      }
      if (view === "history") {
        return this._sendJson(res, 200, {
          channels: [],
          videos: this.stateStore.getMediaHistory("youtube"),
          view,
        });
      }
      const data = await this.mediaProviders.searchYouTube(q);
      return this._sendJson(res, 200, { ...data, view });
    }

    if (pathname === "/api/media/music" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const provider = urlObj.searchParams.get("provider") || "ytmusic"; // "spotify" | "deezer" | "ytmusic"
      const q = urlObj.searchParams.get("q") || "";
      const view = urlObj.searchParams.get("view") || "browse";
      if (view === "history") {
        return this._sendJson(res, 200, {
          provider,
          view,
          tracks: this.stateStore.getMediaHistory("music"),
          artists: [],
          albums: [],
          playlists: [],
        });
      }
      let data;
      if (provider === "spotify") {
        data = await this.mediaProviders.searchSpotify(q);
      } else if (provider === "deezer") {
        data = await this.mediaProviders.searchDeezer(q, "deezer");
      } else if (provider === "soundcloud") {
        data = await this.mediaProviders.searchSoundCloud(q);
      } else {
        data = await this.mediaProviders.searchYtMusic(q);
      }
      return this._sendJson(res, 200, { provider, view, ...data });
    }

    if (pathname === "/api/media/radios" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const category = urlObj.searchParams.get("category") || "";
      const data = await this.mediaProviders.searchRadios({ query: q, category });
      return this._sendJson(res, 200, data);
    }

    if (pathname === "/api/media/arte" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const category = urlObj.searchParams.get("category") || "home";
      const data = await this.mediaProviders.getArteCatalog({ query: q, category });
      return this._sendJson(res, 200, data);
    }

    // --- 🎌 ANIMES (IPTV Séries/Films VF & VOSTFR + Officiel Gratuit YouTube & France.tv) ---
    if (pathname === "/api/media/anime/iptv" && method === "GET") {
      const q = urlObj.searchParams.get("q") || "";
      const kind = urlObj.searchParams.get("kind") || "all";
      const lang = urlObj.searchParams.get("lang") || "all";
      const includeAnimation = urlObj.searchParams.get("includeAnimation") === "1";
      const category = urlObj.searchParams.get("category") || "";
      const favoritesOnly = urlObj.searchParams.get("favoritesOnly") === "1";
      const offset = Number.parseInt(urlObj.searchParams.get("offset") || "0", 10) || 0;
      const limit = Number.parseInt(urlObj.searchParams.get("limit") || "60", 10) || 60;
      const favoritesSet = new Set(this.stateStore.getFavorites());

      const data = await this.iptvService.queryAnimeCatalog({
        q,
        kind,
        lang,
        includeAnimation,
        category,
        favoritesSet,
        favoritesOnly,
        offset,
        limit,
      });
      return this._sendJson(res, 200, data);
    }

    if (pathname === "/api/media/anime/official" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const source = urlObj.searchParams.get("source") || "youtube";
      const q = urlObj.searchParams.get("q") || "";
      const channel = urlObj.searchParams.get("channel") || "adn";
      if (source === "francetv") {
        const data = await this.mediaProviders.getFranceTvCatalog({ query: q });
        return this._sendJson(res, 200, data);
      }
      const data = await this.mediaProviders.getOfficialAnimeYouTube({ query: q, channel });
      return this._sendJson(res, 200, data);
    }

    // --- 📡 KICK.COM ---
    if (pathname === "/api/media/kick" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const category = urlObj.searchParams.get("category") || "";
      const lang = urlObj.searchParams.get("lang") || "fr";
      const view = urlObj.searchParams.get("view") || "browse"; // "browse" | "favorites" | "history"
      if (view === "favorites") {
        return this._sendJson(res, 200, { channels: this.stateStore.getMediaFavorites("kick"), view });
      }
      if (view === "history") {
        return this._sendJson(res, 200, { channels: this.stateStore.getMediaHistory("kick"), view });
      }
      const data = await this.mediaProviders.getKickStreams({ query: q, category, lang });
      return this._sendJson(res, 200, { ...data, view });
    }

    // --- 📱 CLIPS RAPIDES (TikTok / X / Reddit / Instagram / Twitch Clips) ---
    if (pathname === "/api/media/clips" && method === "GET") {
      return this._sendJson(res, 200, {
        history: this.stateStore.getMediaHistory("clips"),
      });
    }

    if (pathname === "/api/media/clips/batch" && method === "POST") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const body = await this._readJsonBody(req);
      const rawUrls = (Array.isArray(body.urls) ? body.urls : [])
        .map((u) => String(u || "").trim())
        .filter((u) => /^https?:\/\//i.test(u))
        .slice(0, 25);
      const urls = [];
      for (const u of rawUrls) {
        const safeUrl = await assertSafeOutboundUrl(u, { allowPrivateLan: false });
        urls.push(safeUrl);
      }
      if (!urls.length) {
        return this._sendJson(res, 400, { error: "Colle au moins un lien vidéo valide (https://...)." });
      }

      const mode = body.mode === "queue" ? "queue" : "play";
      if (mode === "queue") {
        for (const u of urls) {
          const plat = this.mediaProviders.detectClipPlatform(u);
          this.streamManager.enqueue({
            type: "clip",
            id: u,
            name: `${plat} · ${u.slice(0, 56)}`,
            group: plat,
            url: u,
          });
        }
        return this._sendJson(res, 200, {
          ok: true,
          queuedCount: urls.length,
          queue: this.streamManager.getQueue(),
        });
      }

      const voiceTarget = await this._resolvePanelVoiceTarget(body.guildId, body.channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }

      const playable = await this.mediaProviders.resolveSocialClipPlayable(urls[0]);
      this.stateStore.recordMediaHistory("clips", {
        id: playable.id,
        title: playable.name,
        platform: playable.clipPlatform || "Clip Web",
        thumbnail: playable.logo || "",
        durationText: playable.durationSec ? `${Math.floor(playable.durationSec / 60)}:${String(playable.durationSec % 60).padStart(2, "0")}` : "",
        url: urls[0],
      });

      for (const extraUrl of urls.slice(1)) {
        const plat = this.mediaProviders.detectClipPlatform(extraUrl);
        this.streamManager.enqueue({
          type: "clip",
          id: extraUrl,
          name: `${plat} · ${extraUrl.slice(0, 56)}`,
          group: plat,
          url: extraUrl,
        });
      }

      await this.streamManager.startChannel(voiceTarget.target, playable, { autoResume: false });
      this.stateStore.recordEvent({
        type: "clip",
        title: `Clip ${playable.clipPlatform || "Web"} : ${playable.name}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}${urls.length > 1 ? ` (+${urls.length - 1} en file)` : ""}`,
        source: "panel",
      });

      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
        queue: this.streamManager.getQueue(),
        history: this.stateStore.getMediaHistory("clips"),
      });
    }

    if (pathname === "/api/media/music/collection" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const kind = urlObj.searchParams.get("kind") || "album";
      const id = urlObj.searchParams.get("id") || "";
      const data = await this.mediaProviders.getDeezerCollection(kind, id);
      return this._sendJson(res, 200, data);
    }

    if (pathname === "/api/media/play" && method === "POST") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const body = await this._readJsonBody(req);
      const { platform, target, track, meta = {}, guildId, channelId } = body;

      const voiceTarget = await this._resolvePanelVoiceTarget(guildId, channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }

      let playable;
      if (platform === "twitch") {
        playable = await this.mediaProviders.resolveTwitchPlayable(target);
        this.stateStore.recordMediaHistory("twitch", {
          id: playable.id,
          login: playable.id,
          name: meta.name || playable.id,
          title: meta.title || playable.name,
          game: meta.game || "",
          thumbnail: meta.thumbnail || playable.logo,
          avatar: meta.avatar || "",
          url: playable.sourceUrl,
        });
      } else if (platform === "youtube") {
        playable = await this.mediaProviders.resolveYouTubePlayable(target);
        this.stateStore.recordMediaHistory("youtube", {
          id: playable.id,
          title: playable.name,
          channelName: meta.channelName || playable.group.replace(/^YouTube · /, ""),
          thumbnail: meta.thumbnail || playable.logo,
          durationText: meta.durationText || "",
          url: playable.sourceUrl,
        });
      } else if (platform === "music") {
        const trackObj = track || { title: target, artist: "", provider: body.provider || "ytmusic" };
        playable = await this.mediaProviders.resolveMusicPlayable(trackObj, {
          fetchLyrics: this.streamManager.musicLyrics,
        });
        this.stateStore.recordMediaHistory("music", {
          id: trackObj.id || playable.id,
          provider: trackObj.provider || "ytmusic",
          title: playable.musicMeta?.title || trackObj.title,
          artist: playable.musicMeta?.artist || trackObj.artist,
          album: playable.musicMeta?.album || trackObj.album || "",
          cover: playable.musicMeta?.coverUrl || playable.logo,
          durationSec: playable.durationSec,
          durationText: trackObj.durationText || "",
          videoId: playable.musicMeta?.videoId || "",
          url: playable.sourceUrl,
        });
      } else if (platform === "radio") {
        playable = this.mediaProviders.resolveRadioPlayable(body.station || { name: meta.name || target, url: target });
      } else if (platform === "arte") {
        playable = await this.mediaProviders.resolveArtePlayable(target);
      } else if (platform === "francetv") {
        playable = await this.mediaProviders.resolveFranceTvPlayable(target);
      } else if (platform === "kick") {
        playable = await this.mediaProviders.resolveKickPlayable(target);
        this.stateStore.recordMediaHistory("kick", {
          id: playable.id,
          slug: playable.id,
          name: meta.name || playable.id,
          title: meta.title || playable.name,
          game: meta.game || "Kick",
          thumbnail: meta.thumbnail || playable.logo,
          avatar: meta.avatar || "",
          isLive: Boolean(playable.isLive),
          url: playable.sourceUrl,
        });
      } else if (platform === "clip") {
        playable = await this.mediaProviders.resolveSocialClipPlayable(target);
        this.stateStore.recordMediaHistory("clips", {
          id: playable.id,
          title: playable.name,
          platform: playable.clipPlatform || "Clip Web",
          thumbnail: playable.logo || "",
          durationText: playable.durationSec ? `${Math.floor(playable.durationSec / 60)}:${String(playable.durationSec % 60).padStart(2, "0")}` : "",
          url: target,
        });
      } else {
        return this._sendJson(res, 400, { error: "Plateforme média inconnue." });
      }

      await this.streamManager.startChannel(voiceTarget.target, playable, { autoResume: false });
      this.stateStore.recordEvent({
        type: platform,
        title: `Lecture ${platform.toUpperCase()} : ${playable.name}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}`,
        source: "panel",
      });

      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname === "/api/media/details" && method === "GET") {
      if (!this.mediaProviders) return this._sendJson(res, 503, { error: "Service médias indisponible." });
      const title = urlObj.searchParams.get("title") || "";
      const type = urlObj.searchParams.get("type") || "vod";
      const poster = urlObj.searchParams.get("poster") || "";
      const group = urlObj.searchParams.get("group") || "";
      const details = await this.mediaProviders.getMediaDetails({ title, type, poster, group });
      return this._sendJson(res, 200, details);
    }

    if (pathname === "/api/media/favorites/toggle" && method === "POST") {
      const body = await this._readJsonBody(req);
      const resFav = this.stateStore.toggleMediaFavorite(body.platform, body.item);
      return this._sendJson(res, 200, { ok: true, ...resFav });
    }

    if (pathname === "/api/media/history/clear" && method === "POST") {
      const body = await this._readJsonBody(req);
      this.stateStore.clearMediaHistory(body.platform);
      return this._sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/media/accounts" && method === "POST") {
      const body = await this._readJsonBody(req);
      const accounts = this.stateStore.updateMediaAccounts(body);
      this.stateStore.recordEvent({
        type: "accounts",
        title: "Comptes médias mis à jour",
        details: [
          accounts.twitchLinked ? "Twitch lié" : null,
          accounts.youtubeLinked ? "YouTube lié" : null,
          accounts.deezerLinked ? "Deezer lié" : null,
          accounts.debridLinked ? `Débrideur (${accounts.debridProvider}) lié` : null,
        ]
          .filter(Boolean)
          .join(" · ") || "Aucun compte lié",
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, mediaAccounts: accounts });
    }
  return false;
}

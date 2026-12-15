import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { createLogger, sanitizeSecrets } from "../../utils/logger.js";
import { runYtDlpJson, runYtDlpPlaylistJson, extractStreamUrlsFromInfo } from "../ytDlpHelper.js";
import {
  YTM_INNERTUBE,
  DEEZER_API,
  LRCLIB_API,
  RADIO_BROWSER_MIRRORS,
  CURATED_FR_RADIOS,
  MUSIC_TMP_DIR,
  formatDurationSec,
  formatCompactNumber,
  parseDurationLabelToSec,
  fetchJsonWithTimeout,
  parseLrcLyrics,
} from "./mediaUtils.js";

const logger = createLogger("MediaProviders:Music");

export class MusicProviderMixin {
  _mapDeezerTrack(t, providerOverride = "deezer") {
    return {
      id: String(t.id),
      provider: providerOverride,
      title: t.title || t.title_short || "Titre",
      artist: t.artist?.name || "Artiste",
      album: t.album?.title || "",
      cover: t.album?.cover_big || t.album?.cover_medium || t.album?.cover || "",
      durationSec: Number(t.duration) || 0,
      durationText: formatDurationSec(t.duration),
      explicit: Boolean(t.explicit_lyrics),
      videoId: "",
      url: t.link || "",
    };
  }

  async getDeezerHome() {
    const cached = this._getCached("deezer:home", 5 * 60_000);
    if (cached) return cached;

    try {
      const data = await fetchJsonWithTimeout(`${DEEZER_API}/chart/0?limit=18`, {}, 8000);
      const tracks = (data?.tracks?.data || []).map((t) => this._mapDeezerTrack(t, "deezer"));
      const playlists = (data?.playlists?.data || []).slice(0, 10).map((p) => ({
        id: String(p.id),
        provider: "deezer",
        kind: "playlist",
        title: p.title,
        subtitle: `${p.nb_tracks || 0} titres`,
        cover: p.picture_big || p.picture_medium || p.picture || "",
      }));
      const albums = (data?.albums?.data || []).slice(0, 10).map((a) => ({
        id: String(a.id),
        provider: "deezer",
        kind: "album",
        title: a.title,
        subtitle: a.artist?.name || "",
        cover: a.cover_big || a.cover_medium || a.cover || "",
      }));

      const res = { tracks, playlists, albums };
      this._setCached("deezer:home", res);
      return res;
    } catch (err) {
      logger.warn(`Erreur chart Deezer : ${err.message}`);
      return { tracks: [], playlists: [], albums: [] };
    }
  }

  async searchDeezer(rawQuery, providerTag = "deezer") {
    const q = String(rawQuery || "").trim();
    if (!q) {
      const home = await this.getDeezerHome();
      return { query: "", tracks: home.tracks, artists: [], albums: home.albums, playlists: home.playlists };
    }

    // Lien direct deezer.com
    if (/deezer\.com|deezer\.page\.link/i.test(q)) {
      return this.resolveDeezerUrl(q);
    }

    const cacheKey = `${providerTag}:search:${q.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 120_000);
    if (cached) return cached;

    try {
      const enc = encodeURIComponent(q);
      const [tr, ar, al, pl] = await Promise.all([
        fetchJsonWithTimeout(`${DEEZER_API}/search/track?q=${enc}&limit=20`, {}, 7000).catch(() => ({ data: [] })),
        fetchJsonWithTimeout(`${DEEZER_API}/search/artist?q=${enc}&limit=8`, {}, 7000).catch(() => ({ data: [] })),
        fetchJsonWithTimeout(`${DEEZER_API}/search/album?q=${enc}&limit=10`, {}, 7000).catch(() => ({ data: [] })),
        fetchJsonWithTimeout(`${DEEZER_API}/search/playlist?q=${enc}&limit=8`, {}, 7000).catch(() => ({ data: [] })),
      ]);

      const result = {
        query: q,
        tracks: (tr?.data || []).map((t) => this._mapDeezerTrack(t, providerTag)),
        artists: (ar?.data || []).map((a) => ({
          id: String(a.id),
          provider: providerTag,
          kind: "artist",
          name: a.name,
          subtitle: a.nb_fan ? `${formatCompactNumber(a.nb_fan)} fans` : "Artiste",
          cover: a.picture_medium || a.picture || "",
        })),
        albums: (al?.data || []).map((a) => ({
          id: String(a.id),
          provider: providerTag,
          kind: "album",
          title: a.title,
          subtitle: a.artist?.name || "",
          cover: a.cover_big || a.cover_medium || "",
        })),
        playlists: (pl?.data || []).map((p) => ({
          id: String(p.id),
          provider: providerTag,
          kind: "playlist",
          title: p.title,
          subtitle: `${p.nb_tracks || 0} titres`,
          cover: p.picture_big || p.picture_medium || "",
        })),
      };

      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Erreur recherche Deezer : ${err.message}`);
      return { query: q, tracks: [], artists: [], albums: [], playlists: [] };
    }
  }

  async resolveDeezerUrl(url) {
    let finalUrl = url;
    if (/deezer\.page\.link/i.test(url)) {
      try {
        const r = await fetch(url, { redirect: "follow" });
        finalUrl = r.url || url;
      } catch {
        // ignore
      }
    }
    const m = /deezer\.com\/(?:[a-z]{2}\/)?(track|album|playlist|artist)\/(\d+)/i.exec(finalUrl);
    if (!m) {
      return { query: url, tracks: [], artists: [], albums: [], playlists: [] };
    }
    const kind = m[1].toLowerCase();
    const id = m[2];
    if (kind === "track") {
      const t = await fetchJsonWithTimeout(`${DEEZER_API}/track/${id}`, {}, 7000);
      return { query: url, tracks: t?.id ? [this._mapDeezerTrack(t, "deezer")] : [], artists: [], albums: [], playlists: [] };
    }
    const col = await this.getDeezerCollection(kind, id);
    return { query: url, tracks: col.tracks || [], artists: [], albums: [], playlists: [] };
  }

  async getDeezerCollection(kind, id) {
    const endpoint =
      kind === "artist"
        ? `${DEEZER_API}/artist/${id}/top?limit=25`
        : `${DEEZER_API}/${kind}/${id}`;
    const data = await fetchJsonWithTimeout(endpoint, {}, 8000);

    if (kind === "artist") {
      return {
        title: "Top Titres",
        subtitle: "Deezer",
        cover: "",
        tracks: (data?.data || []).map((t) => this._mapDeezerTrack(t, "deezer")),
      };
    }

    const cover = data.cover_big || data.picture_big || data.cover_medium || data.picture_medium || "";
    const list = data?.tracks?.data || [];
    return {
      title: data.title || "Collection",
      subtitle: data.artist?.name || data.creator?.name || `${list.length} titres`,
      cover,
      tracks: list.map((t) => {
        const mapped = this._mapDeezerTrack(t, "deezer");
        if (!mapped.cover) mapped.cover = cover;
        if (!mapped.album && kind === "album") mapped.album = data.title || "";
        return mapped;
      }),
    };
  }

  // --- YouTube Music ---

  async getYtMusicHome() {
    const cached = this._getCached("ytm:home", 5 * 60_000);
    if (cached) return cached;

    // Utilise le top Deezer + recherche YTM pour afficher un accueil riche instantané
    const dz = await this.getDeezerHome();
    const res = {
      tracks: dz.tracks.map((t) => ({ ...t, provider: "ytmusic" })),
      playlists: dz.playlists.map((p) => ({ ...p, provider: "ytmusic" })),
      albums: dz.albums.map((a) => ({ ...a, provider: "ytmusic" })),
    };
    this._setCached("ytm:home", res);
    return res;
  }

  async searchYtMusic(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) {
      const home = await this.getYtMusicHome();
      return { query: "", tracks: home.tracks, artists: [], albums: home.albums, playlists: home.playlists };
    }

    // Lien direct music.youtube.com / youtube.com
    const directId = this._extractYouTubeVideoId(q);
    if (directId) {
      const yt = await this.searchYouTube(q);
      const v = yt.videos[0];
      return {
        query: q,
        tracks: v
          ? [
              {
                id: directId,
                provider: "ytmusic",
                title: v.title,
                artist: v.channelName || "YouTube Music",
                album: "YouTube Music",
                cover: v.thumbnail,
                durationSec: v.durationSec,
                durationText: v.durationText,
                explicit: false,
                videoId: directId,
                url: `https://music.youtube.com/watch?v=${directId}`,
              },
            ]
          : [],
        artists: [],
        albums: [],
        playlists: [],
      };
    }

    const cacheKey = `ytm:search:${q.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 120_000);
    if (cached) return cached;

    try {
      const payload = {
        context: {
          client: {
            clientName: "WEB_REMIX",
            clientVersion: "1.20250201.01.00",
            hl: "fr",
            gl: "FR",
          },
        },
        query: q,
        params: "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D", // Songs filter
      };

      const data = await fetchJsonWithTimeout(
        `${YTM_INNERTUBE}/search`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://music.youtube.com",
            Referer: "https://music.youtube.com/",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          body: JSON.stringify(payload),
        },
        8000
      );

      const tracks = [];
      const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs || [];
      const sections = tabs[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];

      for (const sec of sections) {
        const shelf = sec?.musicShelfRenderer;
        if (!shelf?.contents) continue;
        for (const item of shelf.contents) {
          const flex = item?.musicResponsiveListItemRenderer;
          if (!flex) continue;
          const videoId =
            flex.playlistItemData?.videoId ||
            flex.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId ||
            "";
          if (!videoId) continue;

          const cols = flex.flexColumns || [];
          const title =
            cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.map((r) => r.text).join("") ||
            "Titre";
          const subRuns = cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
          const subParts = subRuns.map((r) => r.text).filter((t) => t && t !== " • " && t !== " & ");
          const artist = subParts[0] || "Artiste";
          const maybeDur = subParts.slice(-1)[0] || "";
          const durationSec = /^\d{1,2}:\d{2}(?::\d{2})?$/.test(maybeDur)
            ? parseDurationLabelToSec(maybeDur)
            : 0;
          const album = subParts.length >= 3 ? subParts[1] : "";
          const cover =
            flex.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails?.slice(-1)[0]?.url ||
            `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
          const explicit = Boolean(
            (flex.badges || []).some((b) =>
              /explicit/i.test(
                b?.musicInlineBadgeRenderer?.accessibilityData?.accessibilityData?.label || ""
              )
            )
          );

          tracks.push({
            id: videoId,
            provider: "ytmusic",
            title,
            artist,
            album,
            cover,
            durationSec,
            durationText: durationSec ? formatDurationSec(durationSec) : "",
            explicit,
            videoId,
            url: `https://music.youtube.com/watch?v=${videoId}`,
          });
        }
      }

      // Complète artistes / albums / playlists via Deezer metadata pour une UX ultra-complète
      const dzMeta = await this.searchDeezer(q, "ytmusic").catch(() => ({
        tracks: [],
        artists: [],
        albums: [],
        playlists: [],
      }));

      const result = {
        query: q,
        tracks: tracks.length > 0 ? tracks.slice(0, 20) : dzMeta.tracks,
        artists: dzMeta.artists,
        albums: dzMeta.albums,
        playlists: dzMeta.playlists,
      };
      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Fallback recherche YT Music -> Deezer/YT : ${err.message}`);
      return this.searchDeezer(q, "ytmusic");
    }
  }

  // --- Spotify (Liens open.spotify.com natifs + Recherche instantanée) ---

  async resolveSpotifyUrl(rawUrl) {
    const m = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/([a-zA-Z0-9]{22})/i.exec(
      String(rawUrl || "")
    );
    if (!m) {
      throw new Error("Lien Spotify invalide (attendu : open.spotify.com/track|album|playlist/...).");
    }
    const kind = m[1].toLowerCase();
    const id = m[2];

    const embedUrl = `https://open.spotify.com/embed/${kind}/${id}`;
    const res = await fetch(embedUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
      },
    });
    if (!res.ok) {
      throw new Error(`Impossible de lire le lien Spotify (HTTP ${res.status}).`);
    }
    const html = await res.text();
    const nextMatch = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/i.exec(html);
    if (!nextMatch) {
      // Fallback oEmbed (track unique)
      const oe = await fetchJsonWithTimeout(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(rawUrl)}`,
        {},
        6000
      );
      return {
        kind,
        title: oe.title || "Spotify",
        cover: oe.thumbnail_url || "",
        tracks: [
          {
            id,
            provider: "spotify",
            title: oe.title || "Titre Spotify",
            artist: oe.author_name || "Spotify",
            album: "",
            cover: oe.thumbnail_url || "",
            durationSec: 0,
            durationText: "",
            explicit: false,
            videoId: "",
            url: rawUrl,
          },
        ],
      };
    }

    const nextJson = JSON.parse(nextMatch[1]);
    const entity = nextJson?.props?.pageProps?.state?.data?.entity || {};
    const cover =
      entity.visualIdentity?.image?.[0]?.url ||
      entity.coverArt?.sources?.[0]?.url ||
      "";

    if (kind === "track") {
      const artists = (entity.artists || []).map((a) => a.name).filter(Boolean).join(", ");
      const durSec = Math.floor((Number(entity.duration) || 0) / 1000);
      return {
        kind: "track",
        title: entity.name || entity.title || "Titre Spotify",
        cover,
        tracks: [
          {
            id,
            provider: "spotify",
            title: entity.name || entity.title || "Titre Spotify",
            artist: artists || entity.subtitle || "Artiste",
            album: "",
            cover,
            durationSec: durSec,
            durationText: formatDurationSec(durSec),
            explicit: Boolean(entity.isExplicit),
            videoId: "",
            url: rawUrl,
          },
        ],
      };
    }

    // Album ou Playlist : extrait toute la liste des titres !
    const rawTracks = entity.trackList || [];
    const tracks = rawTracks.map((t, idx) => {
      const durSec = Math.floor((Number(t.duration) || 0) / 1000);
      return {
        id: t.uid || `${id}-${idx}`,
        provider: "spotify",
        title: t.title || "Titre",
        artist: t.subtitle || entity.subtitle || "Artiste",
        album: kind === "album" ? entity.name || entity.title || "" : "",
        cover,
        durationSec: durSec,
        durationText: formatDurationSec(durSec),
        explicit: Boolean(t.isExplicit),
        videoId: "",
        url: rawUrl,
      };
    });

    return {
      kind,
      title: entity.name || entity.title || "Collection Spotify",
      subtitle: entity.subtitle || `${tracks.length} titres`,
      cover,
      tracks,
    };
  }

  async searchSpotify(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) {
      return { query: "", tracks: [], artists: [], albums: [], playlists: [], notice: "Colle un lien open.spotify.com (titre, album ou playlist) ou recherche un morceau ci-dessus." };
    }

    if (/open\.spotify\.com\//i.test(q)) {
      const resolved = await this.resolveSpotifyUrl(q);
      return {
        query: q,
        collectionTitle: resolved.kind !== "track" ? resolved.title : "",
        collectionCover: resolved.cover || "",
        tracks: resolved.tracks,
        artists: [],
        albums: [],
        playlists: [],
      };
    }

    // Recherche par mots-clés (métadonnées riches + lecture via YouTube Music)
    return this.searchDeezer(q, "spotify");
  }

  // --- Radio automatique Musique ---

  async getNextRadioTrack(currentTrack) {
    if (!currentTrack) return null;
    try {
      if (currentTrack.videoId) {
        const related = await this.getYouTubeRelated(currentTrack.videoId);
        const pick = related.find((v) => v.durationSec > 60 && v.durationSec < 600) || related[0];
        if (pick) {
          return {
            id: pick.id,
            provider: currentTrack.provider || "ytmusic",
            title: pick.title,
            artist: pick.channelName || currentTrack.artist || "Radio",
            album: "Radio automatique",
            cover: pick.thumbnail,
            durationSec: pick.durationSec,
            durationText: pick.durationText,
            videoId: pick.id,
            url: pick.url,
          };
        }
      }
      // Sinon recherche par artiste sur Deezer et prend un autre titre
      if (currentTrack.artist) {
        const dz = await this.searchDeezer(currentTrack.artist, currentTrack.provider || "ytmusic");
        const pick = dz.tracks.find(
          (t) => t.title.toLowerCase() !== String(currentTrack.title || "").toLowerCase()
        );
        if (pick) return pick;
      }
    } catch {
      // ignore
    }
    return null;
  }

  // --- Téléchargement pochette + Paroles synchronisées LRCLIB ---

  async fetchSyncedLyrics(track) {
    const artist = String(track.artist || "").split(/[,&]|feat\.|ft\./i)[0].trim();
    const title = String(track.title || "")
      .replace(/\s*\((?:official|audio|video|lyrics|clip|hd|hq|feat\.[^)]*)\)/gi, "")
      .replace(/\s*\[[^\]]*\]/g, "")
      .trim();

    if (!title) return [];

    try {
      const params = new URLSearchParams({ track_name: title });
      if (artist && artist.toLowerCase() !== "youtube music" && artist.toLowerCase() !== "spotify") {
        params.set("artist_name", artist);
      }
      if (track.durationSec > 20) {
        params.set("duration", String(track.durationSec));
      }

      const data = await fetchJsonWithTimeout(`${LRCLIB_API}/get?${params.toString()}`, {}, 3500);
      if (data?.syncedLyrics) {
        return parseLrcLyrics(data.syncedLyrics);
      }
    } catch {
      // Essaie la recherche souple LRCLIB
      try {
        const q = encodeURIComponent(`${artist} ${title}`.trim());
        const list = await fetchJsonWithTimeout(`${LRCLIB_API}/search?q=${q}`, {}, 3500);
        if (Array.isArray(list)) {
          const hit = list.find((item) => item?.syncedLyrics);
          if (hit?.syncedLyrics) {
            return parseLrcLyrics(hit.syncedLyrics);
          }
        }
      } catch {
        // ignore
      }
    }
    return [];
  }

  async downloadCoverArt(coverUrl, trackId) {
    if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return null;
    try {
      await fsp.mkdir(MUSIC_TMP_DIR, { recursive: true });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(coverUrl, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      const hash = crypto.createHash("sha1").update(String(trackId || coverUrl)).digest("hex").slice(0, 12);
      const filePath = path.join(MUSIC_TMP_DIR, `cover-${hash}.jpg`);
      await fsp.writeFile(filePath, buf);
      return filePath;
    } catch {
      return null;
    }
  }

  // --- SoundCloud (via yt-dlp : recherche scsearch + URLs directes / playlists) ---

  async searchSoundCloud(query = "") {
    const q = String(query || "").trim();

    // Si lien SoundCloud direct (piste ou playlist)
    if (/^https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\//i.test(q)) {
      const data = await runYtDlpPlaylistJson(q, { timeoutMs: 25000 });
      const tracks = (data.entries || [])
        .filter((e) => e && (e.url || e.webpage_url))
        .slice(0, 50)
        .map((e, idx) => ({
          id: String(e.id || `sc-${idx}`),
          provider: "soundcloud",
          title: e.title || "Titre SoundCloud",
          artist: e.uploader || e.channel || "SoundCloud",
          album: data.title && data.entries.length > 1 ? data.title : "",
          cover: e.thumbnail || e.thumbnails?.slice(-1)[0]?.url || "",
          durationSec: Math.floor(Number(e.duration) || 0),
          durationText: e.duration ? formatDurationSec(e.duration) : "",
          explicit: false,
          videoId: "",
          url: e.webpage_url || e.url,
        }));
      return {
        query: q,
        collectionTitle: tracks.length > 1 ? data.title || "Playlist SoundCloud" : "",
        tracks,
        artists: [],
        albums: [],
        playlists: [],
      };
    }

    const effectiveQuery = q || "french rap electro remix";
    const cacheKey = `sc:search:${effectiveQuery.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 180_000);
    if (cached) return cached;

    try {
      const data = await runYtDlpPlaylistJson(`scsearch12:${effectiveQuery}`, { timeoutMs: 22000 });
      const tracks = (data.entries || [])
        .filter((e) => e && (e.url || e.webpage_url))
        .map((e, idx) => ({
          id: String(e.id || `sc-${idx}`),
          provider: "soundcloud",
          title: e.title || "Titre SoundCloud",
          artist: e.uploader || e.channel || "SoundCloud",
          album: "",
          cover: e.thumbnail || e.thumbnails?.slice(-1)[0]?.url || "",
          durationSec: Math.floor(Number(e.duration) || 0),
          durationText: e.duration ? formatDurationSec(e.duration) : "",
          explicit: false,
          videoId: "",
          url: e.webpage_url || e.url,
        }));

      const result = {
        query: q,
        tracks,
        artists: [],
        albums: [],
        playlists: [],
      };
      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Erreur recherche SoundCloud : ${err.message}`);
      return {
        query: q,
        notice: `Impossible de contacter SoundCloud : ${err.message}`,
        tracks: [],
        artists: [],
        albums: [],
        playlists: [],
      };
    }
  }

  // --- Radios FM & Webradios (Sélection FR/Lofi + Recherche Radio Browser 30 000+ stations) ---

  async searchRadios({ query = "", category = "" } = {}) {
    const q = String(query || "").trim();
    const cat = String(category || "").toLowerCase().trim();

    if (!q) {
      const stations = cat
        ? CURATED_FR_RADIOS.filter((r) => r.category === cat)
        : CURATED_FR_RADIOS;
      return { query: "", category: cat, curated: true, stations };
    }

    const cacheKey = `radio:search:${q.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 180_000);
    if (cached) return cached;

    // 1. Filtre d'abord dans les radios FR vérifiées
    const localHits = CURATED_FR_RADIOS.filter(
      (r) =>
        r.name.toLowerCase().includes(q.toLowerCase()) ||
        r.tags.toLowerCase().includes(q.toLowerCase())
    );

    // 2. Interroge l'API ouverte Radio Browser (30 000+ stations mondiales)
    let remoteStations = [];
    for (const mirror of RADIO_BROWSER_MIRRORS) {
      try {
        const params = new URLSearchParams({
          name: q,
          limit: "24",
          hidebroken: "true",
          order: "votes",
          reverse: "true",
        });
        const list = await fetchJsonWithTimeout(
          `${mirror}/json/stations/search?${params.toString()}`,
          { headers: { "User-Agent": "DiscordIPTVStreamer/1.0" } },
          7000
        );
        if (Array.isArray(list)) {
          const seenUrls = new Set(localHits.map((s) => s.url));
          remoteStations = list
            .filter((s) => s?.url_resolved && /^https?:\/\//i.test(s.url_resolved) && !seenUrls.has(s.url_resolved))
            .slice(0, 20)
            .map((s) => ({
              id: `rb-${s.stationuuid || crypto.createHash("sha1").update(s.url_resolved).digest("hex").slice(0, 10)}`,
              name: String(s.name || "Radio").trim(),
              category: "search",
              tags: String(s.tags || s.country || "Webradio")
                .split(",")
                .filter(Boolean)
                .slice(0, 3)
                .join(" · "),
              country: s.countrycode || "",
              bitrate: Number(s.bitrate) || 128,
              url: s.url_resolved,
              favicon: s.favicon || "",
            }));
          break;
        }
      } catch {
        // essaie le miroir suivant
      }
    }

    const result = {
      query: q,
      category: "",
      curated: false,
      stations: [...localHits, ...remoteStations],
    };
    this._setCached(cacheKey, result);
    return result;
  }

  resolveRadioPlayable(station) {
    if (!station?.url || !/^https?:\/\//i.test(station.url)) {
      throw new Error("URL de station radio invalide.");
    }
    return {
      id: String(station.id || `radio-${Date.now()}`),
      type: "music",
      provider: "radio",
      name: String(station.name || "Radio FM").trim(),
      group: `RADIO FM${station.tags ? ` · ${station.tags}` : ""}`,
      logo: station.favicon || "",
      url: station.url,
      sourceUrl: station.url,
      isLive: true,
      isMusic: true,
      isRadio: true,
      durationSec: 0,
      headers: {},
      musicMeta: {
        provider: "radio",
        providerLabel: "RADIO FM",
        title: String(station.name || "Radio FM").trim(),
        artist: station.tags || "En direct",
        album: station.country ? `Direct · ${station.country}` : "En direct",
        coverUrl: station.favicon || "",
        coverPath: null,
        videoId: "",
        lrcEntries: [],
      },
    };
  }


  /**
   * Recherche et résout la meilleure piste SoundCloud NON-DRM correspondant à un titre.
   * Écarte les pistes SoundCloud Go+ DRM, extraits 30s et variantes non demandées (sped up, remix, live...).
   */
  async _resolveSoundCloudNonDrm(artist, title, { expectedDurationSec = 0, skipIds = [] } = {}) {
    const norm = (s) =>
      String(s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();

    const cleanArtist = String(artist || "").trim();
    const cleanTitle = String(title || "").trim();
    const searchQuery = [cleanArtist, cleanTitle].filter(Boolean).join(" ").trim() || cleanTitle;
    if (!searchQuery) {
      throw new Error("Titre musical vide pour la recherche SoundCloud.");
    }

    const data = await runYtDlpPlaylistJson(`scsearch10:${searchQuery}`, { timeoutMs: 18000 });
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const skipSet = new Set(skipIds.map((x) => String(x || "")).filter(Boolean));

    const reqNorm = norm(`${cleanArtist} ${cleanTitle}`);
    const titleWords = norm(cleanTitle)
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2);
    const artistWords = norm(cleanArtist)
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2);
    const unwantedTags = [
      "sped up",
      "speed up",
      "slowed",
      "reverb",
      "nightcore",
      "remix",
      "8d",
      "instrumental",
      "karaoke",
      "cover",
      "live",
      "concert",
      "teaser",
      "extrait",
      "mashup",
    ];

    const ranked = entries
      .filter((e) => e && (e.webpage_url || e.url) && !skipSet.has(String(e.id || "")))
      .map((e) => {
        const candTitle = norm(`${e.title || ""} ${e.uploader || e.channel || ""}`);
        const dur = Math.floor(Number(e.duration) || 0);
        let score = 0;

        // Écarte fortement les extraits 30s Go+ si le titre complet dure > 60s
        if (dur > 0 && dur <= 35 && expectedDurationSec > 60) {
          score -= 100;
        }
        // Bonus de durée proche du titre Spotify/Deezer
        if (expectedDurationSec > 0 && dur > 0) {
          const diff = Math.abs(dur - expectedDurationSec);
          if (diff <= 5) score += 45;
          else if (diff <= 15) score += 28;
          else if (diff <= 35) score += 10;
          else if (diff > 90) score -= 20;
        }

        for (const w of titleWords) {
          if (candTitle.includes(w)) score += 12;
        }
        for (const w of artistWords) {
          if (candTitle.includes(w)) score += 8;
        }

        // Pénalise les variantes non demandées (sped up, remix, live, slowed...)
        for (const tag of unwantedTags) {
          if (candTitle.includes(tag) && !reqNorm.includes(tag)) {
            score -= 35;
          }
        }

        return { entry: e, score };
      })
      .sort((a, b) => b.score - a.score);

    let lastErr = null;
    for (const { entry } of ranked.slice(0, 6)) {
      const candUrl = entry.webpage_url || entry.url;
      try {
        const info = await runYtDlpJson(candUrl, {
          format: "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
          cookiesTxt: "",
          timeoutMs: 16000,
        });
        const stream = extractStreamUrlsFromInfo(info);
        if (stream.audioUrl || stream.videoUrl) {
          return info;
        }
      } catch (err) {
        lastErr = err;
        logger.debug(`Candidat SoundCloud ignoré (${entry.id || candUrl}) : ${err.message}`);
      }
    }

    throw lastErr || new Error(`Aucune version lisible sans DRM trouvée sur SoundCloud pour "${searchQuery}".`);
  }

  /**
   * Résout un titre musical (Spotify, Deezer, YT Music ou SoundCloud) en flux audio + pochette + paroles synchronisées !
   */
  async resolveMusicPlayable(track, { fetchLyrics = true } = {}) {
    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const provider = track.provider || "ytmusic";
    const cleanTitle = String(track.title || "Musique").trim();
    const cleanArtist = String(track.artist || "").trim();
    const expectedDur = Math.floor(Number(track.durationSec) || 0);
    const isSoundCloudTrack = provider === "soundcloud" || Boolean(track.url && /soundcloud\.com\//i.test(track.url));

    const resolveAudioInfo = async () => {
      if (isSoundCloudTrack) {
        if (track.url) {
          try {
            return await runYtDlpJson(track.url, {
              format: "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
              cookiesTxt: "",
              timeoutMs: 20000,
            });
          } catch (scErr) {
            if (/drm|protected|preview|go\+/i.test(String(scErr?.message || ""))) {
              logger.warn(`Piste SoundCloud DRM (${track.id || track.url}) → recherche d'une version sans DRM...`);
              return await this._resolveSoundCloudNonDrm(cleanArtist, cleanTitle, {
                expectedDurationSec: expectedDur,
                skipIds: [track.id],
              });
            }
            throw scErr;
          }
        }
        return await this._resolveSoundCloudNonDrm(cleanArtist, cleanTitle, {
          expectedDurationSec: expectedDur,
        });
      }

      // Si YouTube a récemment bloqué cette IP (anti-bot datacenter), bascule directement sur SoundCloud (10 min)
      const ytCookiesSig = String(accounts.youtubeCookies || "").length;
      if (
        this._ytMusicBlockedUntil &&
        Date.now() < this._ytMusicBlockedUntil &&
        this._ytMusicBlockedCookiesSig === ytCookiesSig
      ) {
        return await this._resolveSoundCloudNonDrm(cleanArtist, cleanTitle, {
          expectedDurationSec: expectedDur,
        });
      }

      let target;
      if (track.videoId && /^[a-zA-Z0-9_-]{11}$/.test(track.videoId)) {
        target = `https://music.youtube.com/watch?v=${track.videoId}`;
      } else if (track.url && /youtube\.com\/watch|youtu\.be\//i.test(track.url)) {
        target = track.url;
      } else {
        const searchStr = `${cleanArtist} - ${cleanTitle} audio`.trim();
        const ytFound = await this.searchYouTube(searchStr).catch(() => ({ videos: [] }));
        const foundId = ytFound?.videos?.[0]?.id;
        target =
          foundId && /^[a-zA-Z0-9_-]{11}$/.test(foundId)
            ? `https://www.youtube.com/watch?v=${foundId}`
            : `ytsearch1:${searchStr}`;
      }

      try {
        return await runYtDlpJson(target, {
          format: "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
          cookiesTxt: accounts.youtubeCookies || "",
          timeoutMs: 25000,
        });
      } catch (ytErr) {
        const msg = String(ytErr?.message || "");
        if (/sign in to confirm|not a bot|403|forbidden|requested format/i.test(msg)) {
          this._ytMusicBlockedUntil = Date.now() + 10 * 60_000;
          this._ytMusicBlockedCookiesSig = ytCookiesSig;
        }
        logger.warn(`YouTube indisponible pour "${cleanArtist} - ${cleanTitle}" (${msg}) → fallback SoundCloud...`);
        return await this._resolveSoundCloudNonDrm(cleanArtist, cleanTitle, {
          expectedDurationSec: expectedDur,
        });
      }
    };

    const [ytInfo, coverPath, lrcEntries] = await Promise.all([
      resolveAudioInfo(),
      this.downloadCoverArt(track.cover, track.id || cleanTitle),
      fetchLyrics ? this.fetchSyncedLyrics(track) : Promise.resolve([]),
    ]);

    const stream = extractStreamUrlsFromInfo(ytInfo);
    const resolvedCoverPath =
      coverPath || (stream.thumbnail ? await this.downloadCoverArt(stream.thumbnail, stream.id) : null);

    const providerLabels = {
      spotify: "SPOTIFY",
      deezer: "DEEZER",
      ytmusic: "YT MUSIC",
      soundcloud: "SOUNDCLOUD",
      radio: "RADIO FM",
    };

    return {
      id: String(track.id || stream.id || `mus-${Date.now()}`),
      type: "music",
      provider,
      name: cleanArtist ? `${cleanArtist} — ${cleanTitle}` : cleanTitle,
      group: `${providerLabels[provider] || "MUSIQUE"}${track.album ? ` · ${track.album}` : ""}`,
      logo: track.cover || stream.thumbnail || "",
      url: stream.audioUrl || stream.videoUrl,
      sourceUrl: track.url || stream.webpageUrl || "",
      isLive: false,
      isMusic: true,
      durationSec: track.durationSec || stream.durationSec || 0,
      headers: stream.headers || {},
      musicMeta: {
        provider,
        providerLabel: providerLabels[provider] || "MUSIQUE",
        title: cleanTitle,
        artist: cleanArtist || stream.uploader || "Artiste",
        album: track.album || "",
        coverUrl: track.cover || stream.thumbnail || "",
        coverPath: resolvedCoverPath,
        videoId: track.videoId || stream.id || "",
        lrcEntries,
      },
    };
  }
}

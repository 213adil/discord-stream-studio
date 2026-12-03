import crypto from "node:crypto";
import { createLogger, sanitizeSecrets } from "../../utils/logger.js";
import { runYtDlpJson, extractStreamUrlsFromInfo } from "../ytDlpHelper.js";
import {
  ARTE_CATEGORY_PATHS,
  formatDurationSec,
  formatCompactNumber,
  parseDurationLabelToSec,
  fetchJsonWithTimeout,
} from "./mediaUtils.js";

const logger = createLogger("MediaProviders:VideoCatalog");

export class VideoCatalogProviderMixin {
  async _fetchArtePlayerConfig(programId) {
    const pid = String(programId || "").trim();
    if (!pid) return null;
    const cacheKey = `arte:cfg:${pid}`;
    const cached = this._getCached(cacheKey, 15 * 60_000);
    if (cached) return cached;

    try {
      const json = await fetchJsonWithTimeout(
        `https://api.arte.tv/api/player/v2/config/fr/${encodeURIComponent(pid)}`,
        {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
            Accept: "application/json",
          },
        },
        7000
      );
      const attrs = json?.data?.attributes || {};
      const meta = attrs.metadata || {};
      const streams = Array.isArray(attrs.streams) ? attrs.streams : [];
      if (!meta.title || streams.length === 0) return null;

      // Choisit le flux VF ou VOSTFR prioritaire
      const preferred =
        streams.find((s) => /fran[cç]ais|vf/i.test(s?.versions?.[0]?.label || "")) ||
        streams.find((s) => /vost|sous-titr/i.test(s?.versions?.[0]?.label || "")) ||
        streams[0];

      const durationSec = Number(meta.duration?.seconds) || 0;
      const item = {
        id: pid,
        title: meta.title,
        subtitle: meta.subtitle || "",
        description: (meta.description || "").slice(0, 220),
        durationSec,
        durationText: durationSec ? formatDurationSec(durationSec) : "",
        thumbnail: meta.images?.[0]?.url || "",
        audioLabel: preferred?.versions?.[0]?.label || "FR",
        streamUrl: preferred?.url || "",
        url: `https://www.arte.tv/fr/videos/${pid}/`,
      };
      this._setCached(cacheKey, item);
      return item;
    } catch {
      return null;
    }
  }

  async getArteCatalog({ query = "", category = "home" } = {}) {
    const q = String(query || "").trim();
    const cat = ARTE_CATEGORY_PATHS[category] ? category : "home";

    // Si lien arte.tv direct collé
    const directMatch = /arte\.tv\/[a-z]{2}\/videos\/(\d{6}-\d{3}-[A-Z0-9]+)/i.exec(q);
    if (directMatch) {
      const item = await this._fetchArtePlayerConfig(directMatch[1]);
      return { query: q, category: cat, videos: item ? [item] : [] };
    }

    const cacheKey = q ? `arte:search:${q.toLowerCase()}` : `arte:cat:${cat}`;
    const cached = this._getCached(cacheKey, 180_000);
    if (cached) return cached;

    const targetUrl = q
      ? `https://www.arte.tv/fr/search/?q=${encodeURIComponent(q)}`
      : `https://www.arte.tv${ARTE_CATEGORY_PATHS[cat]}`;

    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      const res = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
          "Accept-Language": "fr-FR,fr;q=0.9",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();

      const seen = new Set();
      const ids = [];
      for (const m of html.matchAll(/\/fr\/videos\/(\d{6}-\d{3}-[A-Z0-9]+)\//g)) {
        const pid = m[1];
        if (!seen.has(pid)) {
          seen.add(pid);
          ids.push(pid);
          if (ids.length >= 18) break;
        }
      }

      const hydrated = (await Promise.all(ids.map((id) => this._fetchArtePlayerConfig(id)))).filter(Boolean);
      const result = { query: q, category: cat, videos: hydrated };
      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Erreur chargement catalogue ARTE.tv : ${err.message}`);
      return { query: q, category: cat, videos: [] };
    }
  }

  async resolveArtePlayable(programIdOrUrl) {
    const raw = String(programIdOrUrl || "").trim();
    const m = /(\d{6}-\d{3}-[A-Z0-9]+)/i.exec(raw);
    if (!m) {
      throw new Error("Identifiant ou URL ARTE.tv invalide.");
    }
    const item = await this._fetchArtePlayerConfig(m[1]);
    if (!item || !item.streamUrl) {
      throw new Error("Ce programme ARTE.tv n'est pas disponible en lecture directe.");
    }
    return {
      id: item.id,
      type: "vod",
      provider: "arte",
      name: item.subtitle ? `${item.title} — ${item.subtitle}` : item.title,
      group: `ARTE.tv · ${item.audioLabel || "FR"}`,
      logo: item.thumbnail || "",
      url: item.streamUrl,
      sourceUrl: item.url,
      isLive: false,
      durationSec: item.durationSec || 0,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      },
    };
  }

  // --- 🎌 Animes Officiels Gratuits (YouTube Officiel : ADN, Crunchyroll FR, Ani-One, GundamInfo, TMS + France.tv) ---

  async getOfficialAnimeYouTube({ query = "", channel = "adn" } = {}) {
    const q = String(query || "").trim();
    const presets = {
      adn: "ADN Animation Digital Network episode complet VF VOSTFR",
      crunchyroll: "Crunchyroll FR episode 1 complet officiel VF VOSTFR",
      anione: "Ani-One Asia full episode official",
      gundam: "GundamInfo full episode official",
      tms: "TMS Official anime full episode",
    };

    const searchQuery = q
      ? /^https?:\/\//i.test(q)
        ? q
        : `${q} episode complet officiel anime`
      : presets[channel] || presets.adn;

    const cacheKey = `anime:yt:${channel}:${searchQuery.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 180_000);
    if (cached) return cached;

    const res = await this.searchYouTube(searchQuery);
    let videos = res.videos || [];

    // En navigation preset (sans recherche personnalisée), privilégie les vrais épisodes complets (>= 5 min)
    if (!q && videos.length > 0) {
      const fullEpisodes = videos.filter((v) => {
        const sec = parseDurationLabelToSec(v.durationText || "");
        return sec >= 300 || sec === 0;
      });
      if (fullEpisodes.length >= 3) {
        videos = fullEpisodes;
      }
    }

    const result = {
      source: "youtube",
      channel,
      query: q,
      videos: videos.slice(0, 24),
    };
    this._setCached(cacheKey, result);
    return result;
  }

  async getFranceTvCatalog({ query = "" } = {}) {
    const q = String(query || "").trim();

    // Si lien france.tv direct collé
    if (/^https?:\/\/(?:www\.)?france\.tv\//i.test(q)) {
      try {
        const info = await runYtDlpJson(q, {
          format: "bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
          timeoutMs: 20000,
        });
        const stream = extractStreamUrlsFromInfo(info);
        return {
          source: "francetv",
          query: q,
          videos: [
            {
              id: stream.id || q,
              title: stream.title || "Programme France.tv",
              channelName: stream.uploader || "France.tv",
              thumbnail: stream.thumbnail || "",
              durationSec: stream.durationSec || 0,
              durationText: stream.durationSec ? formatDurationSec(stream.durationSec) : "",
              url: q,
            },
          ],
        };
      } catch {
        return {
          source: "francetv",
          query: q,
          videos: [
            {
              id: q,
              title: q.split("/").pop()?.replace(/\.html$/i, "").replace(/-/g, " ") || "Vidéo France.tv",
              channelName: "France.tv",
              thumbnail: "",
              durationSec: 0,
              durationText: "",
              url: q,
            },
          ],
        };
      }
    }

    const cacheKey = `anime:ftv:${q.toLowerCase() || "featured"}`;
    const cached = this._getCached(cacheKey, 180_000);
    if (cached) return cached;

    const targetUrl = q
      ? `https://www.france.tv/recherche/?q=${encodeURIComponent(q)}`
      : "https://www.france.tv/slash/";

    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      const res = await fetch(targetUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
          "Accept-Language": "fr-FR,fr;q=0.9",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();

      const seen = new Set();
      const videos = [];

      // Extrait les liens d'épisodes/vidéos France.tv (/.../1234567-titre.html) avec miniature éventuelle proche
      const linkRe = /href="(\/[a-z0-9/_-]+\/\d{5,}-[a-z0-9-]+\.html)"/gi;
      let m;
      while ((m = linkRe.exec(html)) !== null) {
        const rel = m[1];
        if (seen.has(rel)) continue;
        seen.add(rel);

        const fullUrl = `https://www.france.tv${rel}`;
        const slugPart = rel.split("/").pop()?.replace(/^\d+-/, "").replace(/\.html$/i, "") || "";
        const seriesSlug = rel.split("/").filter(Boolean)[1] || "France.tv";
        const fallbackTitle = slugPart
          .split("-")
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
          .join(" ")
          .trim();

        // Cherche une image proche dans la carte HTML ; utilise le slug propre pour éviter les aria-label de carrousel
        const ctx = html.slice(Math.max(0, m.index - 200), Math.min(html.length, m.index + 900));
        const imgMatch = /https:\/\/[^"'\s]+\.(?:jpg|jpeg|png|webp)(?:\?[^"'\s]*)?/i.exec(ctx);
        const tagWindow = html.slice(m.index, Math.min(html.length, m.index + 320));
        const rawLabel = /(?:title|aria-label)="([^"]{6,120})"/i.exec(tagWindow)?.[1] || "";
        const goodLabel = rawLabel && !/passer cette liste|nos recos|voir plus|acceder/i.test(rawLabel) ? rawLabel : "";

        videos.push({
          id: rel,
          title: (goodLabel || fallbackTitle || "Programme France.tv")
            .replace(/&apos;/g, "'")
            .replace(/&#039;/g, "'")
            .replace(/&amp;/g, "&"),
          channelName: `France.tv · ${seriesSlug.replace(/-/g, " ")}`,
          thumbnail: imgMatch?.[0] || "",
          durationSec: 0,
          durationText: "France.tv",
          url: fullUrl,
        });
        if (videos.length >= 20) break;
      }

      const result = { source: "francetv", query: q, videos };
      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Erreur catalogue France.tv : ${err.message}`);
      return { source: "francetv", query: q, videos: [] };
    }
  }

  async resolveFranceTvPlayable(urlOrPath) {
    const raw = String(urlOrPath || "").trim();
    const url = /^https?:\/\//i.test(raw) ? raw : `https://www.france.tv${raw.startsWith("/") ? raw : `/${raw}`}`;
    const info = await runYtDlpJson(url, {
      format: "bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
      timeoutMs: 25000,
    });
    const stream = extractStreamUrlsFromInfo(info);
    if (!stream.videoUrl) {
      throw new Error("Impossible d'extraire le flux vidéo France.tv (peut-être expiré ou géo-restreint).");
    }
    return {
      id: String(stream.id || `ftv-${Date.now()}`),
      type: "vod",
      provider: "francetv",
      name: stream.title || "Programme France.tv",
      group: `France.tv${stream.uploader ? ` · ${stream.uploader}` : ""}`,
      logo: stream.thumbnail || "",
      url: stream.videoUrl,
      audioUrl: stream.audioUrl && stream.audioUrl !== stream.videoUrl ? stream.audioUrl : "",
      sourceUrl: url,
      isLive: false,
      durationSec: stream.durationSec || 0,
      headers: stream.headers || {},
    };
  }

  // --- 📡 Kick.com (Top lives FR/Monde, catégories, recherche & flux HLS direct AWS IVS) ---

  async getKickStreams({ query = "", category = "", lang = "fr" } = {}) {
    const q = String(query || "").trim();
    const cat = String(category || "").trim();
    const cleanLang = String(lang || "").toLowerCase().trim();
    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      Accept: "application/json",
    };

    // 1. Lien kick.com/<slug> direct
    const urlMatch = /kick\.com\/([a-zA-Z0-9_-]+)/i.exec(q);
    if (urlMatch && !["categories", "browse", "video"].includes(urlMatch[1].toLowerCase())) {
      const slug = urlMatch[1];
      try {
        const ch = await fetchJsonWithTimeout(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, { headers }, 8000);
        const live = ch?.livestream;
        return {
          query: q,
          category: "",
          channels: [
            {
              id: ch.slug || slug,
              slug: ch.slug || slug,
              name: ch.user?.username || slug,
              title: live?.session_title || (live?.is_live ? "En direct sur Kick" : "Chaîne hors ligne"),
              game: live?.categories?.[0]?.name || "Kick",
              viewers: Number(live?.viewer_count || 0),
              viewersText: formatCompactNumber(live?.viewer_count || 0),
              thumbnail: live?.thumbnail?.url || ch.banner_image?.url || "",
              avatar: ch.user?.profile_pic || "",
              isLive: Boolean(live?.is_live),
              url: `https://kick.com/${ch.slug || slug}`,
            },
          ],
        };
      } catch (err) {
        logger.warn(`Erreur lookup chaîne Kick "${slug}" : ${err.message}`);
      }
    }

    // 2. Recherche Kick
    if (q) {
      const cacheKey = `kick:search:${q.toLowerCase()}`;
      const cached = this._getCached(cacheKey, 60_000);
      if (cached) return cached;

      try {
        const data = await fetchJsonWithTimeout(
          `https://kick.com/api/search?searched_word=${encodeURIComponent(q)}`,
          { headers },
          9000
        );
        const list = Array.isArray(data?.channels) ? data.channels : [];
        const channels = list.slice(0, 24).map((c) => {
          const live = c.livestream;
          return {
            id: c.slug,
            slug: c.slug,
            name: c.user?.username || c.slug,
            title: live?.session_title || (c.is_live ? "En direct sur Kick" : "Hors ligne"),
            game: live?.categories?.[0]?.name || "Kick",
            viewers: Number(live?.viewer_count || c.viewers_count || 0),
            viewersText: formatCompactNumber(live?.viewer_count || c.viewers_count || 0),
            thumbnail: live?.thumbnail?.url || c.banner_image?.url || "",
            avatar: c.user?.profile_pic || "",
            isLive: Boolean(c.is_live || live?.is_live),
            url: `https://kick.com/${c.slug}`,
          };
        });
        // Lives actifs en premier
        channels.sort((a, b) => Number(b.isLive) - Number(a.isLive) || b.viewers - a.viewers);
        const resObj = { query: q, category: "", channels };
        this._setCached(cacheKey, resObj);
        return resObj;
      } catch (err) {
        logger.warn(`Erreur recherche Kick : ${err.message}`);
        return { query: q, category: "", channels: [] };
      }
    }

    // 3. Top livestreams FR / Monde / par catégorie
    const cacheKey = `kick:top:${cleanLang}:${cat.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 60_000);
    if (cached) return cached;

    const fetchLivestreams = async (langParam, catParam) => {
      const params = new URLSearchParams({
        limit: "24",
        sort: "viewer_count_desc",
      });
      if (langParam) params.set("language", langParam);
      if (catParam) params.set("category", catParam);
      const data = await fetchJsonWithTimeout(
        `https://web.kick.com/api/v1/livestreams?${params.toString()}`,
        { headers },
        9000
      );
      return Array.isArray(data?.data?.livestreams) ? data.data.livestreams : [];
    };

    try {
      let raw = await fetchLivestreams(cleanLang, cat);
      if (raw.length < 4 && cleanLang) {
        const globalRaw = await fetchLivestreams("", cat);
        const seen = new Set(raw.map((x) => x?.channel?.slug));
        for (const item of globalRaw) {
          if (item?.channel?.slug && !seen.has(item.channel.slug)) {
            raw.push(item);
            seen.add(item.channel.slug);
          }
        }
      }

      const channels = raw
        .filter((x) => x?.channel?.slug)
        .slice(0, 24)
        .map((x) => ({
          id: x.channel.slug,
          slug: x.channel.slug,
          name: x.channel.username || x.channel.slug,
          title: x.title || "En direct sur Kick",
          game: x.category?.name || "Just Chatting",
          viewers: Number(x.viewer_count || 0),
          viewersText: formatCompactNumber(x.viewer_count || 0),
          thumbnail: x.thumbnail?.src || "",
          avatar: x.channel.profile_pic || "",
          isLive: true,
          url: `https://kick.com/${x.channel.slug}`,
        }));

      const resObj = { query: "", category: cat, channels };
      this._setCached(cacheKey, resObj);
      return resObj;
    } catch (err) {
      logger.warn(`Erreur chargement lives Kick : ${err.message}`);
      return { query: "", category: cat, channels: [] };
    }
  }

  async resolveKickPlayable(slugOrUrl) {
    const raw = String(slugOrUrl || "").trim();
    const isVodUrl = /kick\.com\/[^/]+\/videos\/|kick\.com\/video\//i.test(raw);
    const slugMatch = /kick\.com\/([a-zA-Z0-9_-]+)/i.exec(raw);
    const slug = slugMatch ? slugMatch[1] : raw.replace(/^@/, "");

    const headers = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      Accept: "application/json",
    };

    if (!isVodUrl && slug) {
      try {
        const ch = await fetchJsonWithTimeout(
          `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
          { headers },
          9000
        );
        if (ch?.playback_url && ch?.livestream?.is_live) {
          const username = ch.user?.username || slug;
          const title = ch.livestream?.session_title || `${username} (live)`;
          const game = ch.livestream?.categories?.[0]?.name || "Kick";
          return {
            id: slug,
            type: "kick",
            provider: "kick",
            name: `${username} — ${title}`,
            group: `Kick · ${game}`,
            logo: ch.livestream?.thumbnail?.url || ch.user?.profile_pic || "",
            url: ch.playback_url,
            sourceUrl: `https://kick.com/${slug}`,
            isLive: true,
            sourceFps: 60,
            headers: {
              "User-Agent": headers["User-Agent"],
              Origin: "https://kick.com",
              Referer: "https://kick.com/",
            },
          };
        }
      } catch (err) {
        logger.debug(`Fallback yt-dlp pour Kick "${slug}" : ${err.message}`);
      }
    }

    // Repli yt-dlp (VOD Kick ou live alternatif)
    const targetUrl = /^https?:\/\//i.test(raw) ? raw : `https://kick.com/${slug}`;
    const info = await runYtDlpJson(targetUrl, {
      format: "bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
      timeoutMs: 25000,
    });
    const stream = extractStreamUrlsFromInfo(info);
    if (!stream.videoUrl) {
      throw new Error("Cette chaîne Kick n'est pas en direct ou le flux est inaccessible.");
    }
    return {
      id: slug || stream.id || `kick-${Date.now()}`,
      type: "kick",
      provider: "kick",
      name: stream.uploader ? `${stream.uploader} — ${stream.title}` : stream.title || slug,
      group: "Kick",
      logo: stream.thumbnail || "",
      url: stream.videoUrl,
      audioUrl: stream.audioUrl && stream.audioUrl !== stream.videoUrl ? stream.audioUrl : "",
      sourceUrl: targetUrl,
      isLive: Boolean(stream.isLive),
      durationSec: stream.durationSec || 0,
      sourceFps: stream.fps || 60,
      headers: stream.headers || {},
    };
  }

  // --- 📱 Clips Rapides (TikTok · X / Twitter · Reddit · Instagram Reels · Twitch Clips · Vimeo · Dailymotion) ---

  detectClipPlatform(rawUrl) {
    const u = String(rawUrl || "").toLowerCase();
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?tiktok\.com\//.test(u)) return "TikTok";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?(?:x\.com|twitter\.com)\//.test(u)) return "X / Twitter";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?(?:reddit\.com|redd\.it|v\.redd\.it)\//.test(u)) return "Reddit";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?instagram\.com\//.test(u)) return "Instagram";
    if (/(?:^https?:\/\/)?(?:clips\.twitch\.tv|twitch\.tv\/[^/]+\/clip\/)/.test(u)) return "Clip Twitch";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?streamable\.com\//.test(u)) return "Streamable";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?vimeo\.com\//.test(u)) return "Vimeo";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?(?:dailymotion\.com|dai\.ly)\//.test(u)) return "Dailymotion";
    if (/(?:^https?:\/\/)?(?:[\w-]+\.)?(?:youtube\.com\/shorts\/|youtu\.be\/)/.test(u)) return "YouTube Shorts";
    return "Clip Web";
  }

  async resolveSocialClipPlayable(rawUrl) {
    const url = String(rawUrl || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error("Lien de clip invalide (doit commencer par http:// ou https://).");
    }

    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const platformLabel = this.detectClipPlatform(url);
    const isYt = /youtube\.com|youtu\.be/i.test(url);

    const info = await runYtDlpJson(url, {
      format: "bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
      cookiesTxt: isYt ? accounts.youtubeCookies || "" : "",
      timeoutMs: 25000,
    });
    const stream = extractStreamUrlsFromInfo(info);
    if (!stream.videoUrl) {
      throw new Error(`Impossible d'extraire la vidéo depuis ${platformLabel}.`);
    }

    const title = (stream.title || `Clip ${platformLabel}`).slice(0, 100);
    return {
      id: `clip-${stream.id || crypto.createHash("sha1").update(url).digest("hex").slice(0, 10)}`,
      type: "vod",
      provider: "clip",
      clipPlatform: platformLabel,
      name: stream.uploader && !title.toLowerCase().includes(stream.uploader.toLowerCase())
        ? `${stream.uploader} — ${title}`
        : title,
      group: `${platformLabel}${stream.uploader ? ` · ${stream.uploader}` : ""}`,
      logo: stream.thumbnail || "",
      url: stream.videoUrl,
      audioUrl: stream.audioUrl && stream.audioUrl !== stream.videoUrl ? stream.audioUrl : "",
      sourceUrl: url,
      isLive: false,
      durationSec: stream.durationSec || 0,
      headers: stream.headers || {},
    };
  }
}

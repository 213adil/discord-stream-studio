import fs from "node:fs/promises";
import { createLogger } from "../utils/logger.js";
import { assertSafeOutboundUrl } from "../utils/urlSecurity.js";

const logger = createLogger("IPTV");

/**
 * Normalise une chaîne pour une recherche souple :
 * - minuscules
 * - suppression des accents (é -> e, ç -> c, etc.)
 * - conservation des caractères alphanumériques et du '+' (ex: Canal+)
 */
function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9+]+/g, " ")
    .trim();
}

/**
 * Nettoie les préfixes/suffixes bruyants typiques des listes IPTV.
 */
function cleanChannelName(name) {
  return normalizeText(
    String(name || "")
      .replace(/^[\s|[\]()\-:]*([a-z]{2,4})[\s|[\]()\-:]+/i, "")
      .replace(/\b(4k|uhd|fhd|hd|sd|hevc|h265|h264|50fps|60fps|raw|vip|backup|bak|fr|uk|us)\b/gi, " ")
  );
}

/**
 * Détecte les faux flux "bannières / séparateurs de catégorie" dans les listes IPTV
 * (ex: "▀▄ FR ▀▄▀▄ CANAL+ ▄▀▄▀▄", "===== SPORT =====", "### FRANCE ###") qui renvoient HTTP 4xx.
 */
function isSeparatorBanner(rawName) {
  const s = String(rawName || "");
  return /[▀▄█▓▒░▬═╔╗╚╝★☆♦♣♠●○■□▲▼►◄]/.test(s) || /^[\s#=*~\-_.]{3,}|[\s#=*~\-_.]{3,}$/.test(s);
}

/**
 * Score de préférence qualité & langue à égalité de pertinence textuelle.
 */
function computeQualityBonus(rawName, groupName, preferredLang = "FR") {
  const upper = String(rawName || "").toUpperCase();
  const upperGroup = String(groupName || "").toUpperCase();
  let bonus = 0;

  if (isSeparatorBanner(rawName)) {
    return -5000;
  }

  if (preferredLang) {
    const langRegex = new RegExp(`(^|[\\s|[(\\-:])${preferredLang}($|[\\s|\\])\\-:])`, "i");
    if (langRegex.test(upper) || langRegex.test(upperGroup)) {
      bonus += 120;
    }
  }

  if (/\b(FHD|1080P)\b/.test(upper)) bonus += 20;
  else if (/\b(HD|720P)\b/.test(upper)) bonus += 12;
  else if (/\b(4K|UHD)\b/.test(upper)) bonus += 6;
  else if (/\bSD\b/.test(upper)) bonus -= 5;

  if (/\b(HEVC|H265)\b/.test(upper)) bonus -= 15;
  if (/\b(BACKUP|BAK|LOW)\b/.test(upper)) bonus -= 10;
  return bonus;
}

/**
 * Service de gestion IPTV complet :
 * - Chaînes Live (Xtream Codes & M3U/M3U8)
 * - Catalogue Films VOD & Séries + Épisodes (Xtream Codes)
 * - Infos d'abonnement Xtream (statut, expiration, connexions actives/max)
 * - Cache mémoire + recherche floue + pagination rapide pour le panel web
 */
export class IptvService {
  /**
   * @param {import("../config/config.js").config["iptv"]} iptvConfig
   */
  constructor(iptvConfig) {
    this._defaultConfig = {
      ...iptvConfig,
      xtream: iptvConfig.xtream ? { ...iptvConfig.xtream } : null,
      m3u: iptvConfig.m3u ? { ...iptvConfig.m3u } : null,
    };
    this.config = iptvConfig;

    this.channels = [];
    this.lastLoadedAt = 0;
    this.loadingPromise = null;

    this.vodStreams = [];
    this.vodLoadedAt = 0;
    this.vodLoadingPromise = null;

    this.seriesList = [];
    this.seriesLoadedAt = 0;
    this.seriesLoadingPromise = null;

    this.accountInfo = null;
    this.accountCheckedAt = 0;

    /** Cache serveur des épisodes de séries (évite d'exposer les URLs Xtream au navigateur) */
    this._seriesCache = new Map();

    /** Derniers résultats de !search Discord pour permettre !iptv #2 */
    this.lastSearchResults = [];
  }

  /**
   * Bascule à chaud vers un profil IPTV (Xtream ou M3U) ou rétablit la source .env (`profile = null`).
   */
  async applySourceConfig(profile) {
    if (!profile) {
      this.config.mode = this._defaultConfig.mode;
      this.config.xtream = this._defaultConfig.xtream ? { ...this._defaultConfig.xtream } : null;
      this.config.m3u = this._defaultConfig.m3u ? { ...this._defaultConfig.m3u } : null;
    } else if (profile.mode === "m3u") {
      await assertSafeOutboundUrl(profile.m3uUrl, { allowPrivateLan: true });
      this.config.mode = "m3u";
      this.config.m3u = { url: profile.m3uUrl };
    } else {
      await assertSafeOutboundUrl(profile.xtreamHost, { allowPrivateLan: true });
      this.config.mode = "xtream";
      this.config.xtream = {
        host: profile.xtreamHost,
        username: profile.xtreamUsername,
        password: profile.xtreamPassword,
        format: this._defaultConfig.xtream?.format || "ts",
      };
    }

    this.channels = [];
    this.lastLoadedAt = 0;
    this.vodStreams = [];
    this.vodLoadedAt = 0;
    this.seriesList = [];
    this.seriesLoadedAt = 0;
    this._seriesCache.clear();
    this.accountInfo = null;
    this.accountCheckedAt = 0;

    const channels = await this.getChannels(true);
    const subscription = await this.getAccountInfo(true).catch(() => null);
    return { channelsCount: channels.length, subscription };
  }

  /**
   * Retourne les compteurs actuels du catalogue.
   */
  getCounts() {
    return {
      live: this.channels.length,
      vod: this.vodStreams.length,
      series: this.seriesList.length,
    };
  }

  /**
   * Charge (ou retourne depuis le cache) les chaînes live.
   */
  async getChannels(forceRefresh = false) {
    const isCacheValid =
      !forceRefresh &&
      this.channels.length > 0 &&
      Date.now() - this.lastLoadedAt < this.config.cacheTtlMs;

    if (isCacheValid) return this.channels;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = this._loadChannels()
      .then((channels) => {
        this.channels = channels;
        this.lastLoadedAt = Date.now();
        logger.info(`Liste IPTV chargée avec succès : ${channels.length} chaînes disponibles.`);
        return channels;
      })
      .finally(() => {
        this.loadingPromise = null;
      });

    return this.loadingPromise;
  }

  /**
   * Charge les films VOD (Xtream Codes uniquement).
   */
  async getVodStreams(forceRefresh = false) {
    if (this.config.mode !== "xtream") return [];

    const isCacheValid =
      !forceRefresh &&
      this.vodStreams.length > 0 &&
      Date.now() - this.vodLoadedAt < this.config.cacheTtlMs;

    if (isCacheValid) return this.vodStreams;
    if (this.vodLoadingPromise) return this.vodLoadingPromise;

    this.vodLoadingPromise = this._loadVodFromXtream()
      .then((items) => {
        this.vodStreams = items;
        this.vodLoadedAt = Date.now();
        logger.info(`Catalogue VOD chargé : ${items.length} films disponibles.`);
        return items;
      })
      .finally(() => {
        this.vodLoadingPromise = null;
      });

    return this.vodLoadingPromise;
  }

  /**
   * Charge les séries (Xtream Codes uniquement).
   */
  async getSeries(forceRefresh = false) {
    if (this.config.mode !== "xtream") return [];

    const isCacheValid =
      !forceRefresh &&
      this.seriesList.length > 0 &&
      Date.now() - this.seriesLoadedAt < this.config.cacheTtlMs;

    if (isCacheValid) return this.seriesList;
    if (this.seriesLoadingPromise) return this.seriesLoadingPromise;

    this.seriesLoadingPromise = this._loadSeriesFromXtream()
      .then((items) => {
        this.seriesList = items;
        this.seriesLoadedAt = Date.now();
        logger.info(`Catalogue Séries chargé : ${items.length} séries disponibles.`);
        return items;
      })
      .finally(() => {
        this.seriesLoadingPromise = null;
      });

    return this.seriesLoadingPromise;
  }

  /**
   * Charge les saisons & épisodes d'une série spécifique (Xtream Codes).
   * @param {string} seriesId
   */
  async getSeriesInfo(seriesId) {
    if (this.config.mode !== "xtream") {
      throw new Error("Les séries sont disponibles uniquement en mode Xtream Codes.");
    }

    const { host, username, password } = this.config.xtream;
    const baseApi = `${host}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
    const res = await this._fetchWithTimeout(
      `${baseApi}&action=get_series_info&series_id=${encodeURIComponent(seriesId)}`,
      25000
    );

    if (!res.ok) {
      throw new Error(`Impossible de charger la série (HTTP ${res.status}).`);
    }

    const data = await res.json();
    const encUser = encodeURIComponent(username);
    const encPass = encodeURIComponent(password);
    const serverSeasons = [];
    const clientSeasons = [];

    if (data?.episodes && typeof data.episodes === "object") {
      const seasonNums = Object.keys(data.episodes).sort((a, b) => Number(a) - Number(b));
      for (const sNum of seasonNums) {
        const eps = Array.isArray(data.episodes[sNum]) ? data.episodes[sNum] : [];
        const mappedServer = eps.map((ep) => {
          const ext = ep.container_extension || "mp4";
          return {
            key: `series:${seriesId}:${ep.id}`,
            id: String(ep.id),
            seriesId: String(seriesId),
            season: String(sNum),
            episodeNum: ep.episode_num ?? "",
            title: ep.title || `S${String(sNum).padStart(2, "0")}E${String(ep.episode_num || "").padStart(2, "0")}`,
            duration: ep.info?.duration || "",
            plot: ep.info?.plot || "",
            logo: ep.info?.movie_image || data.info?.cover || "",
            group: data.info?.name || "Série",
            type: "episode",
            url: `${host}/series/${encUser}/${encPass}/${ep.id}.${ext}`,
            headers: {},
          };
        });
        serverSeasons.push({ season: sNum, episodes: mappedServer });
        // Ne jamais exposer les URLs contenant les identifiants Xtream au navigateur
        clientSeasons.push({
          season: sNum,
          episodes: mappedServer.map(({ url: _omitUrl, headers: _omitHeaders, ...pub }) => pub),
        });
      }
    }

    const seriesMeta = {
      id: String(seriesId),
      name: data?.info?.name || "Série",
      cover: data?.info?.cover || "",
      plot: data?.info?.plot || "",
      rating: data?.info?.rating || "",
      seasons: serverSeasons,
      cachedAt: Date.now(),
    };
    this._seriesCache.set(String(seriesId), seriesMeta);
    if (this._seriesCache.size > 40) {
      const oldestKey = this._seriesCache.keys().next().value;
      if (oldestKey) this._seriesCache.delete(oldestKey);
    }

    return {
      id: seriesMeta.id,
      name: seriesMeta.name,
      cover: seriesMeta.cover,
      plot: seriesMeta.plot,
      rating: seriesMeta.rating,
      seasons: clientSeasons,
    };
  }

  /**
   * Résout un épisode de série Xtream côté serveur uniquement (sans jamais accepter d'URL cliente).
   */
  async resolveSeriesEpisode(seriesId, episodeId) {
    const sid = String(seriesId || "").trim();
    const eid = String(episodeId || "").trim();
    if (!sid || !eid) return null;

    let cached = this._seriesCache.get(sid);
    if (!cached || Date.now() - cached.cachedAt > 30 * 60 * 1000) {
      await this.getSeriesInfo(sid);
      cached = this._seriesCache.get(sid);
    }
    if (!cached) return null;

    for (const season of cached.seasons || []) {
      const idx = season.episodes.findIndex((ep) => String(ep.id) === eid);
      if (idx !== -1) {
        const ep = season.episodes[idx];
        const playable = {
          id: ep.id,
          seriesId: sid,
          type: "episode",
          name: `${cached.name} — ${ep.title}`,
          group: cached.name || "Série",
          logo: ep.logo || cached.cover || "",
          url: ep.url,
          headers: {},
        };
        const seriesContext = {
          seriesId: sid,
          seriesName: cached.name || "Série",
          season: season.season,
          episodeIndex: idx,
          episodes: season.episodes.map((e) => ({ ...e })),
        };
        return { playable, seriesContext };
      }
    }
    return null;
  }

  /**
   * Vérifie les informations d'abonnement IPTV (statut, date d'expiration, connexions).
   */
  async getAccountInfo(forceRefresh = false) {
    if (
      !forceRefresh &&
      this.accountInfo &&
      Date.now() - this.accountCheckedAt < 10 * 60 * 1000
    ) {
      return this.accountInfo;
    }

    if (this.config.mode !== "xtream") {
      let hostLabel = "Playlist locale";
      if (this.config.m3u.url) {
        try {
          hostLabel = new URL(this.config.m3u.url).hostname;
        } catch {
          hostLabel = "URL M3U";
        }
      }
      this.accountInfo = {
        mode: "M3U",
        server: hostLabel,
        username: "M3U",
        status: "Active",
        expDate: null,
        activeConnections: null,
        maxConnections: null,
        format: "M3U",
        checkedAt: new Date().toISOString(),
      };
      this.accountCheckedAt = Date.now();
      return this.accountInfo;
    }

    const { host, username, password, outputFormat } = this.config.xtream;
    const baseApi = `${host}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    let hostName = host;
    try {
      hostName = new URL(host).hostname;
    } catch {
      // keep raw host
    }

    try {
      const res = await this._fetchWithTimeout(baseApi, 15000);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      const userInfo = data?.user_info || {};
      const expEpoch = Number.parseInt(userInfo.exp_date, 10);

      this.accountInfo = {
        mode: "XTREAM",
        server: data?.server_info?.url || hostName,
        username: userInfo.username || username,
        status: userInfo.status || "Active",
        expDate: Number.isFinite(expEpoch) && expEpoch > 0 ? new Date(expEpoch * 1000).toISOString() : null,
        activeConnections: Number.parseInt(userInfo.active_cons ?? "0", 10),
        maxConnections: Number.parseInt(userInfo.max_connections ?? "1", 10),
        format: outputFormat.toUpperCase(),
        checkedAt: new Date().toISOString(),
      };
      this.accountCheckedAt = Date.now();
      return this.accountInfo;
    } catch (err) {
      logger.warn(`Impossible de vérifier l'abonnement Xtream : ${err.message}`);
      return (
        this.accountInfo || {
          mode: "XTREAM",
          server: hostName,
          username,
          status: "Inconnu",
          expDate: null,
          activeConnections: null,
          maxConnections: null,
          format: outputFormat.toUpperCase(),
          checkedAt: new Date().toISOString(),
        }
      );
    }
  }

  /**
   * Recharge manuellement le catalogue (Live + vide cache VOD/Séries).
   */
  async refresh() {
    this.vodStreams = [];
    this.vodLoadedAt = 0;
    this.seriesList = [];
    this.seriesLoadedAt = 0;
    return this.getChannels(true);
  }

  /**
   * Recherche filtrée & paginée pour le panel web (Chaînes, Films, Séries).
   */
  async queryCatalog({
    type = "live",
    q = "",
    category = "",
    favoritesSet = new Set(),
    favoritesOnly = false,
    offset = 0,
    limit = 60,
  }) {
    let sourceList;
    if (type === "vod") {
      sourceList = await this.getVodStreams();
    } else if (type === "series") {
      sourceList = await this.getSeries();
    } else {
      sourceList = await this.getChannels();
    }

    // Construit la liste des catégories avec compteurs
    /** @type {Map<string, number>} */
    const catCounts = new Map();
    for (const item of sourceList) {
      const grp = item.group || "Autre";
      catCounts.set(grp, (catCounts.get(grp) || 0) + 1);
    }
    const categories = [...catCounts.entries()].map(([name, count]) => ({ name, count }));

    const normQ = normalizeText(q);
    const tokens = normQ ? normQ.split(" ").filter(Boolean) : [];

    const filtered = [];
    for (const item of sourceList) {
      if (category && item.group !== category) continue;
      const favKey = `${type}:${item.id}`;
      if (favoritesOnly && !favoritesSet.has(favKey)) continue;

      if (tokens.length > 0) {
        const hay = `${item.normalizedName} ${normalizeText(item.group)}`;
        if (!tokens.every((t) => hay.includes(t))) continue;
      }

      filtered.push({
        key: favKey,
        id: item.id,
        type,
        name: item.name,
        group: item.group,
        logo: item.logo,
        favorited: favoritesSet.has(favKey),
      });
    }

    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.min(120, Math.max(12, Number(limit) || 60));
    const page = filtered.slice(safeOffset, safeOffset + safeLimit);

    return {
      type,
      items: page,
      total: filtered.length,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeOffset + page.length < filtered.length,
      categories,
      counts: this.getCounts(),
    };
  }

  /**
   * Catalogue dédié 🎌 Animes IPTV : regroupe automatiquement les Séries et Films
   * Mangas / Animes (VF & VOSTFR) de l'abonnement Xtream, avec filtres type/langue/animation.
   */
  async queryAnimeCatalog({
    q = "",
    kind = "all", // "all" | "series" | "vod"
    lang = "all", // "all" | "vf" | "vostfr"
    includeAnimation = false,
    category = "",
    favoritesSet = new Set(),
    favoritesOnly = false,
    offset = 0,
    limit = 60,
  } = {}) {
    const [seriesList, vodList] = await Promise.all([
      this.getSeries().catch(() => []),
      this.getVodStreams().catch(() => []),
    ]);

    const STRICT_ANIME_RE =
      /(?:^|[^a-z])(anime|animes|manga|mangas|japanim|crunchyroll|adn|wakanim|otaku|shonen|seinen|ghibli)(?:$|[^a-z])/i;
    const ANIMATION_RE = /(?:^|[^a-z])(animation|dessin\s*anime)(?:$|[^a-z])/i;
    const VOST_RE = /\b(vostfr|vost|sub\s*fr|multi\s*sub)\b/i;
    const VF_RE = /\b(vf|fr|french|truefrench|multi)\b/i;

    const isAnimeItem = (item) => {
      const grp = String(item.group || "");
      const name = String(item.name || "");
      if (STRICT_ANIME_RE.test(grp)) return true;
      if (ANIMATION_RE.test(grp) && (includeAnimation || VOST_RE.test(name))) return true;
      return false;
    };

    const detectLangTag = (item) => {
      const hay = `${item.name || ""} ${item.group || ""}`;
      if (VOST_RE.test(hay)) return "VOSTFR";
      if (VF_RE.test(hay)) return "VF";
      return "";
    };

    const rawPool = [];
    for (const s of seriesList) {
      if (isAnimeItem(s)) {
        rawPool.push({
          ...s,
          type: "series",
          kindLabel: "Série",
          langTag: detectLangTag(s),
          strictAnime: STRICT_ANIME_RE.test(s.group || ""),
        });
      }
    }
    for (const v of vodList) {
      if (isAnimeItem(v)) {
        rawPool.push({
          ...v,
          type: "vod",
          kindLabel: "Film",
          langTag: detectLangTag(v),
          strictAnime: STRICT_ANIME_RE.test(v.group || ""),
        });
      }
    }

    // Priorise les purs Mangas/Animes avant les catégories Animation générales
    rawPool.sort((a, b) => {
      if (a.strictAnime !== b.strictAnime) return a.strictAnime ? -1 : 1;
      if (a.type !== b.type) return a.type === "series" ? -1 : 1;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });

    const catCounts = new Map();
    let seriesCount = 0;
    let vodCount = 0;
    for (const item of rawPool) {
      const grp = item.group || "Animes";
      catCounts.set(grp, (catCounts.get(grp) || 0) + 1);
      if (item.type === "series") seriesCount += 1;
      else vodCount += 1;
    }
    const categories = [...catCounts.entries()].map(([name, count]) => ({ name, count }));

    const normQ = normalizeText(q);
    const tokens = normQ ? normQ.split(" ").filter(Boolean) : [];

    const filtered = [];
    for (const item of rawPool) {
      if (kind !== "all" && item.type !== kind) continue;
      if (category && item.group !== category) continue;
      if (lang === "vostfr" && item.langTag !== "VOSTFR") continue;
      if (lang === "vf" && item.langTag === "VOSTFR") continue;

      const favKey = `${item.type}:${item.id}`;
      if (favoritesOnly && !favoritesSet.has(favKey)) continue;

      if (tokens.length > 0) {
        const hay = `${item.normalizedName} ${normalizeText(item.group)}`;
        if (!tokens.every((t) => hay.includes(t))) continue;
      }

      filtered.push({
        key: favKey,
        id: item.id,
        type: item.type,
        kindLabel: item.kindLabel,
        langTag: item.langTag,
        name: item.name,
        group: item.group,
        logo: item.logo,
        favorited: favoritesSet.has(favKey),
      });
    }

    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.min(120, Math.max(12, Number(limit) || 60));
    const page = filtered.slice(safeOffset, safeOffset + safeLimit);

    return {
      items: page,
      total: filtered.length,
      seriesCount,
      vodCount,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeOffset + page.length < filtered.length,
      categories,
    };
  }

  /**
   * Trouve un élément jouable par type + id (pour le panel web POST /api/play).
   */
  async findItemById(type, id) {
    const cleanId = String(id || "");
    if (type === "vod") {
      const list = await this.getVodStreams();
      return list.find((item) => item.id === cleanId) || null;
    }
    const list = await this.getChannels();
    return list.find((item) => item.id === cleanId) || null;
  }

  /**
   * Recherche floue pour les commandes Discord (!search / !iptv).
   */
  async searchChannels(query, limit = 15) {
    const channels = await this.getChannels();
    const normQuery = normalizeText(query);
    if (!normQuery) return [];

    const tokens = normQuery.split(" ").filter(Boolean);
    const scored = [];

    for (const channel of channels) {
      let score = 0;

      if (channel.cleanName === normQuery || channel.normalizedName === normQuery) {
        score = 1000;
      } else if (channel.cleanName.startsWith(normQuery)) {
        score = 800;
      } else if (channel.normalizedName.includes(normQuery)) {
        score = 650;
      } else if (channel.cleanName.includes(normQuery)) {
        score = 600;
      } else {
        const haystack = `${channel.normalizedName} ${normalizeText(channel.group)}`;
        const matchedTokens = tokens.filter((t) => haystack.includes(t));
        if (matchedTokens.length === tokens.length) {
          const allInName = tokens.every((t) => channel.normalizedName.includes(t));
          score = allInName ? 500 : 320;
        } else if (tokens.length > 1 && matchedTokens.length >= Math.ceil(tokens.length * 0.7)) {
          score = 150 + matchedTokens.length * 25;
        }
      }

      if (score > 0) {
        const lengthPenalty = Math.min(channel.cleanName.length, 40) * 0.5;
        const finalScore =
          score +
          computeQualityBonus(channel.name, channel.group, this.config.preferredLang) -
          lengthPenalty;
        scored.push({ channel, score: finalScore });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const results = scored.slice(0, limit).map((item) => item.channel);
    this.lastSearchResults = results;
    return results;
  }

  /**
   * Trouve la meilleure chaîne correspondant à une requête utilisateur (!iptv).
   */
  async findBestChannel(query) {
    const trimmed = String(query || "").trim();
    if (!trimmed) return null;

    const indexMatch = /^#(\d+)$/.exec(trimmed);
    if (indexMatch) {
      const idx = Number.parseInt(indexMatch[1], 10) - 1;
      if (idx >= 0 && idx < this.lastSearchResults.length) {
        return this.lastSearchResults[idx];
      }
      return null;
    }

    const matches = await this.searchChannels(trimmed, 5);
    return matches[0] || null;
  }

  /**
   * Retourne jusqu'à `limit` variantes alternatives (FHD / HD / H265 / Backup) d'une chaîne
   * pour l'auto-fallback en cas de flux HTTP 4XX/458 hors-ligne.
   * @param {any} channel
   * @param {number} [limit=3]
   */
  async getFallbackCandidates(channel, limit = 3) {
    if (!channel || channel.type !== "live") return [];
    const query = channel.cleanName || channel.name;
    if (!query) return [];
    const matches = await this.searchChannels(query, limit + 4);
    return matches
      .filter((c) => c.id !== channel.id && !isSeparatorBanner(c.name))
      .slice(0, limit);
  }

  /**
   * Récupère le guide TV (EPG court : programme en cours + prochains) d'une chaîne Xtream Codes.
   * Décode automatiquement les champs Base64 UTF-8 renvoyés par Xtream Codes.
   * @param {string} streamId
   * @param {number} [limit=6]
   */
  async getShortEpg(streamId, limit = 6) {
    if (this.config.mode !== "xtream" || !streamId) {
      return { streamId: String(streamId || ""), now: null, upcoming: [], listings: [] };
    }

    const { host, username, password } = this.config.xtream;
    const url =
      `${host}/player_api.php?username=${encodeURIComponent(username)}` +
      `&password=${encodeURIComponent(password)}` +
      `&action=get_short_epg&stream_id=${encodeURIComponent(streamId)}&limit=${limit}`;

    try {
      const res = await this._fetchWithTimeout(url, 12000);
      if (!res.ok) {
        return { streamId: String(streamId), now: null, upcoming: [], listings: [] };
      }

      const data = await res.json();
      const rawListings = Array.isArray(data?.epg_listings) ? data.epg_listings : [];
      const nowSec = Math.floor(Date.now() / 1000);

      const decodeB64 = (val) => {
        if (!val) return "";
        const str = String(val).trim();
        // Xtream Codes encode généralement title & description en base64
        if (/^[A-Za-z0-9+/=]+$/.test(str) && str.length >= 4 && str.length % 4 === 0) {
          try {
            const decoded = Buffer.from(str, "base64").toString("utf8");
            if (decoded && !decoded.includes("\uFFFD")) return decoded.trim();
          } catch {
            // fallback texte brut
          }
        }
        return str;
      };

      const listings = rawListings.map((item) => {
        const startTs = Number.parseInt(item.start_timestamp, 10) || 0;
        const stopTs = Number.parseInt(item.stop_timestamp, 10) || 0;
        const isCurrent = startTs > 0 && stopTs > 0 && nowSec >= startTs && nowSec < stopTs;
        const progressPct =
          isCurrent && stopTs > startTs
            ? Math.min(100, Math.max(0, Math.round(((nowSec - startTs) / (stopTs - startTs)) * 100)))
            : 0;

        return {
          title: decodeB64(item.title) || "Programme sans titre",
          description: decodeB64(item.description),
          startIso: startTs ? new Date(startTs * 1000).toISOString() : item.start || "",
          stopIso: stopTs ? new Date(stopTs * 1000).toISOString() : item.end || "",
          startTs,
          stopTs,
          isCurrent,
          progressPct,
        };
      });

      const now = listings.find((l) => l.isCurrent) || listings[0] || null;
      const upcoming = now ? listings.filter((l) => l !== now) : listings;

      return {
        streamId: String(streamId),
        now,
        upcoming,
        listings,
      };
    } catch (err) {
      logger.debug(`EPG indisponible pour stream ${streamId} : ${err.message}`);
      return { streamId: String(streamId), now: null, upcoming: [], listings: [] };
    }
  }

  // ============================================================================
  // CHARGEMENT INTERNE XTREAM & M3U
  // ============================================================================

  async _loadChannels() {
    if (this.config.mode === "xtream") {
      return this._loadFromXtream();
    }
    return this._loadFromM3u();
  }

  async _loadFromXtream() {
    const { host, username, password, outputFormat } = this.config.xtream;
    const baseApi = `${host}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    logger.info(`Chargement de la liste Xtream Codes depuis ${host}...`);

    const [categoriesRes, streamsRes] = await Promise.all([
      this._fetchWithTimeout(`${baseApi}&action=get_live_categories`, 20000).catch(() => null),
      this._fetchWithTimeout(`${baseApi}&action=get_live_streams`, 30000),
    ]);

    if (!streamsRes.ok) {
      throw new Error(
        `Échec API Xtream Codes (HTTP ${streamsRes.status} ${streamsRes.statusText}). Vérifiez vos identifiants.`
      );
    }

    const categoryMap = await this._parseCategoriesMap(categoriesRes);
    const streams = await streamsRes.json();
    if (!Array.isArray(streams)) {
      throw new Error(
        "Réponse Xtream Codes inattendue (liste de chaînes invalide). Vérifiez XTREAM_USERNAME / XTREAM_PASSWORD."
      );
    }

    const ext = outputFormat === "m3u8" ? "m3u8" : "ts";
    const encUser = encodeURIComponent(username);
    const encPass = encodeURIComponent(password);

    return streams
      .filter((s) => s && s.stream_id && s.name)
      .map((s) => {
        const name = String(s.name).trim();
        const group = categoryMap.get(String(s.category_id)) || "Live TV";
        return {
          id: String(s.stream_id),
          type: "live",
          name,
          normalizedName: normalizeText(name),
          cleanName: cleanChannelName(name),
          group,
          url: `${host}/live/${encUser}/${encPass}/${s.stream_id}.${ext}`,
          logo: s.stream_icon ? String(s.stream_icon) : "",
          headers: {},
        };
      });
  }

  async _loadVodFromXtream() {
    const { host, username, password } = this.config.xtream;
    const baseApi = `${host}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    const [categoriesRes, vodRes] = await Promise.all([
      this._fetchWithTimeout(`${baseApi}&action=get_vod_categories`, 20000).catch(() => null),
      this._fetchWithTimeout(`${baseApi}&action=get_vod_streams`, 45000),
    ]);

    if (!vodRes.ok) {
      throw new Error(`Impossible de charger les films VOD (HTTP ${vodRes.status}).`);
    }

    const categoryMap = await this._parseCategoriesMap(categoriesRes);
    const list = await vodRes.json();
    if (!Array.isArray(list)) return [];

    const encUser = encodeURIComponent(username);
    const encPass = encodeURIComponent(password);

    return list
      .filter((m) => m && m.stream_id && m.name)
      .map((m) => {
        const name = String(m.name).trim();
        const ext = m.container_extension || "mp4";
        const group = categoryMap.get(String(m.category_id)) || "Films";
        return {
          id: String(m.stream_id),
          type: "vod",
          name,
          normalizedName: normalizeText(name),
          cleanName: cleanChannelName(name),
          group,
          url: `${host}/movie/${encUser}/${encPass}/${m.stream_id}.${ext}`,
          logo: m.stream_icon ? String(m.stream_icon) : "",
          headers: {},
        };
      });
  }

  async _loadSeriesFromXtream() {
    const { host, username, password } = this.config.xtream;
    const baseApi = `${host}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    const [categoriesRes, seriesRes] = await Promise.all([
      this._fetchWithTimeout(`${baseApi}&action=get_series_categories`, 20000).catch(() => null),
      this._fetchWithTimeout(`${baseApi}&action=get_series`, 45000),
    ]);

    if (!seriesRes.ok) {
      throw new Error(`Impossible de charger les séries (HTTP ${seriesRes.status}).`);
    }

    const categoryMap = await this._parseCategoriesMap(categoriesRes);
    const list = await seriesRes.json();
    if (!Array.isArray(list)) return [];

    return list
      .filter((s) => s && s.series_id && s.name)
      .map((s) => {
        const name = String(s.name).trim();
        const group = categoryMap.get(String(s.category_id)) || "Séries";
        return {
          id: String(s.series_id),
          type: "series",
          name,
          normalizedName: normalizeText(name),
          cleanName: cleanChannelName(name),
          group,
          logo: s.cover ? String(s.cover) : "",
        };
      });
  }

  async _parseCategoriesMap(categoriesRes) {
    /** @type {Map<string, string>} */
    const categoryMap = new Map();
    if (categoriesRes && categoriesRes.ok) {
      try {
        const categories = await categoriesRes.json();
        if (Array.isArray(categories)) {
          for (const cat of categories) {
            if (cat?.category_id && cat?.category_name) {
              categoryMap.set(String(cat.category_id), String(cat.category_name));
            }
          }
        }
      } catch {
        // non bloquant
      }
    }
    return categoryMap;
  }

  async _loadFromM3u() {
    let content = "";

    if (this.config.m3u.path) {
      logger.info(`Lecture de la playlist M3U locale : ${this.config.m3u.path}`);
      content = await fs.readFile(this.config.m3u.path, "utf8");
    } else if (this.config.m3u.url) {
      logger.info("Téléchargement de la playlist M3U distante...");
      const res = await this._fetchWithTimeout(this.config.m3u.url, 45000);
      if (!res.ok) {
        throw new Error(`Impossible de télécharger la playlist M3U (HTTP ${res.status}).`);
      }
      content = await res.text();
    } else {
      throw new Error("Aucune source M3U configurée (M3U_URL ou M3U_PATH).");
    }

    return this._parseM3uContent(content);
  }

  _parseM3uContent(content) {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const channels = [];

    let pendingMeta = null;
    let pendingHeaders = {};
    let counter = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      if (line.startsWith("#EXTINF:")) {
        const commaIndex = line.lastIndexOf(",");
        const attrsPart = commaIndex !== -1 ? line.slice(8, commaIndex) : line.slice(8);
        const displayName = commaIndex !== -1 ? line.slice(commaIndex + 1).trim() : "";

        const tvgName = this._extractM3uAttr(attrsPart, "tvg-name");
        const groupTitle = this._extractM3uAttr(attrsPart, "group-title") || "IPTV";
        const tvgLogo = this._extractM3uAttr(attrsPart, "tvg-logo") || "";
        const name = displayName || tvgName || `Chaîne ${counter + 1}`;

        pendingMeta = { name, group: groupTitle, logo: tvgLogo };
        pendingHeaders = {};
      } else if (line.startsWith("#EXTVLCOPT:")) {
        const opt = line.slice(11).trim();
        if (opt.toLowerCase().startsWith("http-user-agent=")) {
          pendingHeaders["User-Agent"] = opt.slice(16).trim();
        } else if (opt.toLowerCase().startsWith("http-referrer=")) {
          pendingHeaders["Referer"] = opt.slice(14).trim();
        }
      } else if (!line.startsWith("#") && /^https?:\/\//i.test(line)) {
        counter += 1;
        const name = pendingMeta?.name || `Flux ${counter}`;
        channels.push({
          id: String(counter),
          type: "live",
          name,
          normalizedName: normalizeText(name),
          cleanName: cleanChannelName(name),
          group: pendingMeta?.group || "IPTV",
          url: line,
          logo: pendingMeta?.logo || "",
          headers: pendingHeaders,
        });
        pendingMeta = null;
        pendingHeaders = {};
      }
    }

    return channels;
  }

  _extractM3uAttr(str, attrName) {
    const regex = new RegExp(`${attrName}="([^"]*)"`, "i");
    const match = regex.exec(str);
    return match ? match[1].trim() : "";
  }

  async _fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": this.config.userAgent,
          Accept: "*/*",
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

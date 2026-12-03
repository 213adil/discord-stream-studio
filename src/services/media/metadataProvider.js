import { fetchJsonWithTimeout } from "./mediaUtils.js";

const ANILIST_GQL_URL = "https://graphql.anilist.co";
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";

/**
 * Nettoie un titre issu d'un catalogue IPTV / fichier local pour maximiser les matchs
 * TMDB / AniList / iTunes / YouTube Trailer.
 */
export function cleanMediaTitleForLookup(rawTitle) {
  return String(rawTitle || "")
    .replace(/^[\s|[\]()\-:]*([a-z]{2,4})[\s|[\]()\-:]+/i, "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:19|20)\d{2}\)/g, " ")
    .replace(/\b(?:FR|FRENCH|TRUEFRENCH|VF|VFF|VFQ|VOSTFR|VOST|MULTI|SUBFR|4K|UHD|FHD|HD|SD|1080P|720P|2160P|HDR|HEVC|H265|H264|X264|X265|BLURAY|WEBRIP|WEB-DL|DVDRIP|EXTENDED|INTEGRALE|SAISON\s*\d+|S\d{1,2}E\d{1,2})\b/gi, " ")
    .replace(/[._|]+/g, " ")
    .replace(/\s+-\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripHtmlTags(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Interroge l'API publique AniList GraphQL (zéro clé API) pour les animes.
 */
async function fetchAniListMetadata(cleanTitle) {
  const query = `
    query ($search: String) {
      Media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
        id
        title { romaji english native }
        description(asHtml: false)
        averageScore
        seasonYear
        episodes
        duration
        genres
        coverImage { extraLarge large }
        bannerImage
        trailer { id site thumbnail }
      }
    }
  `;
  const data = await fetchJsonWithTimeout(
    ANILIST_GQL_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables: { search: cleanTitle } }),
    },
    7000
  );
  const m = data?.data?.Media;
  if (!m) return null;

  const trailer =
    m.trailer?.site === "youtube" && m.trailer?.id
      ? {
          videoId: m.trailer.id,
          url: `https://www.youtube.com/watch?v=${m.trailer.id}`,
          title: `${m.title?.english || m.title?.romaji || cleanTitle} — Bande-annonce officielle`,
          thumbnail: m.trailer.thumbnail || `https://i.ytimg.com/vi/${m.trailer.id}/hqdefault.jpg`,
        }
      : null;

  return {
    source: "AniList",
    title: m.title?.english || m.title?.romaji || cleanTitle,
    originalTitle: m.title?.native || m.title?.romaji || "",
    synopsis: stripHtmlTags(m.description || ""),
    rating: m.averageScore ? `${(m.averageScore / 10).toFixed(1)}/10` : "",
    year: m.seasonYear ? String(m.seasonYear) : "",
    durationText: m.episodes
      ? `${m.episodes} ép.${m.duration ? ` · ${m.duration} min` : ""}`
      : m.duration
        ? `${m.duration} min`
        : "",
    genres: Array.isArray(m.genres) ? m.genres.slice(0, 5) : [],
    poster: m.coverImage?.extraLarge || m.coverImage?.large || "",
    banner: m.bannerImage || "",
    trailer,
  };
}

/**
 * Interroge l'API publique iTunes Search FR (films / séries, zéro clé API).
 */
async function fetchItunesMetadata(cleanTitle, type = "vod") {
  const media = type === "series" ? "tvShow" : "movie";
  const url = `${ITUNES_SEARCH_URL}?term=${encodeURIComponent(cleanTitle)}&country=FR&lang=fr_fr&media=${media}&limit=3`;
  const data = await fetchJsonWithTimeout(url, {}, 7000);
  const item = Array.isArray(data?.results) ? data.results[0] : null;
  if (!item) return null;

  const durMin = item.trackTimeMillis ? Math.round(item.trackTimeMillis / 60000) : 0;
  const poster = String(item.artworkUrl100 || "").replace("100x100bb", "600x600bb");

  return {
    source: "iTunes FR",
    title: item.trackName || item.collectionName || cleanTitle,
    originalTitle: item.artistName || "",
    synopsis: stripHtmlTags(item.longDescription || item.shortDescription || ""),
    rating: item.contentAdvisoryRating || "",
    year: item.releaseDate ? String(item.releaseDate).slice(0, 4) : "",
    durationText: durMin > 0 ? `${Math.floor(durMin / 60)}h${String(durMin % 60).padStart(2, "0")}` : "",
    genres: item.primaryGenreName ? [item.primaryGenreName] : [],
    poster,
    banner: "",
    trailer: null,
  };
}

/**
 * Fallback Wikipedia FR REST API (résumé + vignette, zéro clé API).
 */
async function fetchWikipediaFrSummary(cleanTitle) {
  const searchUrl = `https://fr.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(cleanTitle)}&limit=1&format=json`;
  const opensearch = await fetchJsonWithTimeout(searchUrl, {}, 6000);
  const pageTitle = opensearch?.[1]?.[0];
  if (!pageTitle) return null;

  const summaryUrl = `https://fr.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`;
  const sum = await fetchJsonWithTimeout(summaryUrl, {}, 6000);
  if (!sum?.extract) return null;

  return {
    source: "Wikipédia FR",
    title: sum.title || cleanTitle,
    originalTitle: sum.description || "",
    synopsis: sum.extract,
    rating: "",
    year: "",
    durationText: "",
    genres: [],
    poster: sum.thumbnail?.source || "",
    banner: "",
    trailer: null,
  };
}

export class MetadataProviderMixin {
  /**
   * Enrichit une fiche Film / Série / Anime (synopsis, note, genres, durée, affiche HD)
   * et trouve automatiquement la bande-annonce YouTube VF/officielle prête à lancer dans le vocal !
   */
  async getMediaDetails({ title, type = "vod", poster = "", group = "" } = {}) {
    const rawTitle = String(title || "").trim();
    if (!rawTitle) throw new Error("Titre requis pour charger la fiche.");

    const cleanTitle = cleanMediaTitleForLookup(rawTitle) || rawTitle;
    const isAnime =
      type === "anime" ||
      /\b(anime|manga|vostfr|shonen|seinen|crunchyroll|adn)\b/i.test(`${group} ${rawTitle}`);

    const cacheKey = `meta:${isAnime ? "anime" : type}:${cleanTitle.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 30 * 60_000);
    if (cached) return cached;

    let info = null;
    if (isAnime) {
      info = await fetchAniListMetadata(cleanTitle).catch(() => null);
    }
    if (!info) {
      info = await fetchItunesMetadata(cleanTitle, type).catch(() => null);
    }
    if (!info) {
      info = await fetchWikipediaFrSummary(cleanTitle).catch(() => null);
    }

    const result = {
      queryTitle: cleanTitle,
      source: info?.source || "Catalogue",
      title: info?.title || cleanTitle,
      originalTitle: info?.originalTitle || "",
      synopsis: info?.synopsis || "Aucun synopsis trouvé pour ce titre.",
      rating: info?.rating || "",
      year: info?.year || "",
      durationText: info?.durationText || "",
      genres: info?.genres || [],
      poster: info?.poster || poster || "",
      banner: info?.banner || "",
      trailer: info?.trailer || null,
    };

    // Recherche la bande-annonce YouTube VF / officielle si non fournie par AniList
    if (!result.trailer && typeof this.searchYouTube === "function") {
      try {
        const ytQuery = `${cleanTitle}${result.year ? ` ${result.year}` : ""} bande annonce VF`;
        const yt = await this.searchYouTube(ytQuery);
        const first = Array.isArray(yt?.videos) ? yt.videos[0] : null;
        if (first?.id) {
          result.trailer = {
            videoId: first.id,
            url: first.url || `https://www.youtube.com/watch?v=${first.id}`,
            title: first.title || `${cleanTitle} — Bande-annonce`,
            thumbnail: first.thumbnail || `https://i.ytimg.com/vi/${first.id}/hqdefault.jpg`,
            durationText: first.durationText || "",
          };
        }
      } catch {
        // ignore trailer fallback error
      }
    }

    this._setCached(cacheKey, result);
    return result;
  }
}

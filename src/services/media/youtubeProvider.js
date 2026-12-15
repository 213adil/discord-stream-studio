import { createLogger, sanitizeSecrets } from "../../utils/logger.js";
import { runYtDlpJson, runYtDlpPlaylistJson, extractStreamUrlsFromInfo } from "../ytDlpHelper.js";
import {
  YT_INNERTUBE_WEB,
  formatDurationSec,
  parseDurationLabelToSec,
  fetchJsonWithTimeout,
} from "./mediaUtils.js";

const logger = createLogger("MediaProviders:YouTube");

export class YouTubeProviderMixin {
  _extractYouTubeVideoId(input) {
    const s = String(input || "").trim();
    const patterns = [
      /(?:youtube\.com\/watch\?.*v=|youtu\.be\/|youtube\.com\/live\/|youtube\.com\/shorts\/|music\.youtube\.com\/watch\?.*v=)([a-zA-Z0-9_-]{11})/,
    ];
    for (const rx of patterns) {
      const m = rx.exec(s);
      if (m) return m[1];
    }
    return null;
  }

  _isYouTubePlaylistUrl(input) {
    return /youtube\.com\/playlist\?.*list=|youtube\.com\/watch\?.*list=(?!RD)/i.test(String(input || ""));
  }

  async resolveYouTubePlaylist(playlistUrl) {
    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const data = await runYtDlpPlaylistJson(playlistUrl, {
      cookiesTxt: accounts.youtubeCookies || "",
      limit: 50,
    });
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const videos = entries
      .filter((e) => e && e.id)
      .map((e) => ({
        id: e.id,
        title: e.title || `Vidéo ${e.id}`,
        channelName: e.uploader || e.channel || data.uploader || "YouTube",
        thumbnail:
          e.thumbnails?.slice(-1)[0]?.url || `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        durationText: formatDurationSec(e.duration),
        durationSec: Number(e.duration) || 0,
        viewsText: "",
        isLive: false,
        url: `https://www.youtube.com/watch?v=${e.id}`,
      }));

    return {
      playlistTitle: data?.title || "Playlist YouTube",
      videos,
    };
  }

  async getYouTubeRecommendations() {
    const cached = this._getCached("yt:recs", 120_000);
    if (cached) return cached;

    const history = this.stateStore.getMediaHistory("youtube") || [];
    const favs = this.stateStore.getMediaFavorites("youtube") || [];
    const seeds = [];

    if (history[0]?.id) {
      const rel = await this.getYouTubeRelated(history[0].id).catch(() => []);
      seeds.push(...rel);
    }
    if (favs[0]?.name && seeds.length < 12) {
      const res = await this.searchYouTube(favs[0].name).catch(() => ({ videos: [] }));
      seeds.push(...(res.videos || []).slice(0, 8));
    }
    if (seeds.length < 6 && history[1]?.id) {
      const rel2 = await this.getYouTubeRelated(history[1].id).catch(() => []);
      seeds.push(...rel2);
    }

    const seen = new Set(history.slice(0, 5).map((h) => String(h.id)));
    const unique = [];
    for (const v of seeds) {
      if (!v?.id || seen.has(String(v.id))) continue;
      seen.add(String(v.id));
      unique.push(v);
      if (unique.length >= 15) break;
    }

    this._setCached("yt:recs", unique);
    return unique;
  }

  async _fetchYouTubeSearchHtmlData(query) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(
        `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
          },
          signal: controller.signal,
        }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const markers = ["var ytInitialData = ", "window[\"ytInitialData\"] = ", "ytInitialData = "];
      for (const marker of markers) {
        const idx = html.indexOf(marker);
        if (idx === -1) continue;
        const start = html.indexOf("{", idx + marker.length);
        if (start === -1) continue;
        const end = html.indexOf(";</script>", start);
        if (end !== -1) {
          try {
            return JSON.parse(html.slice(start, end));
          } catch {
            // essaie un découpage par accolades équilibrées
          }
        }
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < html.length; i += 1) {
          const ch = html[i];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === "\\") esc = true;
            else if (ch === "\"") inStr = false;
          } else if (ch === "\"") {
            inStr = true;
          } else if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              return JSON.parse(html.slice(start, i + 1));
            }
          }
        }
      }
      throw new Error("ytInitialData introuvable dans la page YouTube.");
    } finally {
      clearTimeout(timer);
    }
  }

  async searchYouTube(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) {
      const recs = await this.getYouTubeRecommendations();
      return { query: "", isRecommendation: recs.length > 0, channels: [], videos: recs };
    }

    // Playlist YouTube complète (youtube.com/playlist?list=... ou watch?...&list=...)
    if (this._isYouTubePlaylistUrl(q)) {
      const pl = await this.resolveYouTubePlaylist(q);
      return {
        query: q,
        playlistTitle: pl.playlistTitle,
        channels: [],
        videos: pl.videos,
      };
    }

    // Si lien vidéo direct
    const directId = this._extractYouTubeVideoId(q);
    if (directId) {
      try {
        const oembed = await fetchJsonWithTimeout(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${directId}`)}&format=json`,
          {},
          5000
        );
        return {
          query: q,
          channels: [],
          videos: [
            {
              id: directId,
              title: oembed.title || "Vidéo YouTube",
              channelName: oembed.author_name || "YouTube",
              thumbnail: oembed.thumbnail_url || `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`,
              durationText: "",
              durationSec: 0,
              viewsText: "",
              isLive: false,
              url: `https://www.youtube.com/watch?v=${directId}`,
            },
          ],
        };
      } catch {
        return {
          query: q,
          channels: [],
          videos: [
            {
              id: directId,
              title: `Vidéo YouTube (${directId})`,
              channelName: "YouTube",
              thumbnail: `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`,
              durationText: "",
              durationSec: 0,
              viewsText: "",
              isLive: false,
              url: `https://www.youtube.com/watch?v=${directId}`,
            },
          ],
        };
      }
    }

    const cacheKey = `yt:search:${q.toLowerCase()}`;
    const cached = this._getCached(cacheKey, 120_000);
    if (cached) return cached;

    const payload = {
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20250201.00.00",
          hl: "fr",
          gl: "FR",
        },
      },
      query: q,
    };

    try {
      let data;
      try {
        data = await fetchJsonWithTimeout(
          `${YT_INNERTUBE_WEB}/search`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            },
            body: JSON.stringify(payload),
          },
          9000
        );
      } catch (innerErr) {
        logger.debug(`InnerTube search indisponible (${innerErr.message}), repli HTML youtube.com/results...`);
        data = await this._fetchYouTubeSearchHtmlData(q);
      }

      const channels = [];
      const videos = [];

      const sections =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

      for (const sec of sections) {
        const items = sec?.itemSectionRenderer?.contents || [];
        for (const item of items) {
          if (item.channelRenderer) {
            const c = item.channelRenderer;
            const thumb = c.thumbnail?.thumbnails?.slice(-1)[0]?.url || "";
            channels.push({
              id: c.channelId,
              name: c.title?.simpleText || "",
              handle: c.subscriberCountText?.simpleText || "",
              subscribers: c.videoCountText?.simpleText || "",
              avatar: thumb.startsWith("//") ? `https:${thumb}` : thumb,
              url: `https://www.youtube.com/channel/${c.channelId}`,
            });
          } else if (item.videoRenderer) {
            const v = item.videoRenderer;
            if (!v.videoId) continue;
            const durText = v.lengthText?.simpleText || "";
            const isLive =
              !durText &&
              Boolean(
                (v.badges || []).some((b) =>
                  /live|en direct/i.test(b?.metadataBadgeRenderer?.label || b?.metadataBadgeRenderer?.style || "")
                ) ||
                  /spectateurs|watching/i.test(
                    v.viewCountText?.runs?.map((r) => r.text).join("") || ""
                  )
              );
            const viewsText =
              v.shortViewCountText?.simpleText ||
              v.viewCountText?.simpleText ||
              v.viewCountText?.runs?.map((r) => r.text).join("") ||
              "";
            const thumb =
              v.thumbnail?.thumbnails?.slice(-1)[0]?.url ||
              `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;

            videos.push({
              id: v.videoId,
              title: v.title?.runs?.map((r) => r.text).join("") || v.title?.simpleText || "Vidéo",
              channelName: v.ownerText?.runs?.[0]?.text || "",
              thumbnail: thumb.startsWith("//") ? `https:${thumb}` : thumb,
              durationText: isLive ? "DIRECT" : durText,
              durationSec: parseDurationLabelToSec(durText),
              viewsText,
              isLive,
              url: `https://www.youtube.com/watch?v=${v.videoId}`,
            });
          }
        }
      }

      const result = { query: q, channels: channels.slice(0, 6), videos: videos.slice(0, 24) };
      this._setCached(cacheKey, result);
      return result;
    } catch (err) {
      logger.warn(`Erreur recherche YouTube InnerTube : ${err.message}`);
      return { query: q, channels: [], videos: [] };
    }
  }

  async getYouTubeRelated(videoId) {
    if (!videoId) return [];
    const payload = {
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20250201.00.00",
          hl: "fr",
          gl: "FR",
        },
      },
      videoId,
    };

    try {
      const data = await fetchJsonWithTimeout(
        `${YT_INNERTUBE_WEB}/next`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        7000
      );

      const results =
        data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results || [];
      const related = [];
      for (const r of results) {
        const v = r.compactVideoRenderer;
        if (!v?.videoId || v.videoId === videoId) continue;
        const durText = v.lengthText?.simpleText || "";
        related.push({
          id: v.videoId,
          title: v.title?.simpleText || v.title?.runs?.map((x) => x.text).join("") || "Vidéo",
          channelName: v.longBylineText?.runs?.[0]?.text || "",
          thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
          durationText: durText,
          durationSec: parseDurationLabelToSec(durText),
          url: `https://www.youtube.com/watch?v=${v.videoId}`,
        });
        if (related.length >= 8) break;
      }
      return related;
    } catch {
      return [];
    }
  }

  async resolveYouTubePlayable(videoIdOrUrl) {
    const raw = String(videoIdOrUrl || "").trim();
    const isUrl = /^https?:\/\//i.test(raw);
    let target;
    if (isUrl) {
      target = raw;
    } else if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) {
      target = `https://www.youtube.com/watch?v=${raw}`;
    } else {
      const searchRes = await this.searchYouTube(raw).catch(() => ({ videos: [] }));
      const firstId = searchRes?.videos?.[0]?.id;
      target =
        firstId && /^[a-zA-Z0-9_-]{11}$/.test(firstId)
          ? `https://www.youtube.com/watch?v=${firstId}`
          : `ytsearch1:${raw}`;
    }

    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const info = await runYtDlpJson(target, {
      format: "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
      cookiesTxt: accounts.youtubeCookies || "",
      timeoutMs: 28000,
    });
    const stream = extractStreamUrlsFromInfo(info);
    const videoId = stream.id || this._extractYouTubeVideoId(stream.webpageUrl) || `yt-${Date.now()}`;

    return {
      id: videoId,
      type: "youtube",
      name: stream.title,
      group: `YouTube · ${stream.uploader || "Vidéo"}`,
      logo: stream.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      url: stream.videoUrl,
      audioUrl: stream.audioUrl || "",
      sourceUrl: stream.webpageUrl || `https://www.youtube.com/watch?v=${videoId}`,
      isLive: stream.isLive,
      sourceFps: stream.fps || 0,
      durationSec: stream.durationSec || 0,
      headers: stream.headers || {},
    };
  }
}

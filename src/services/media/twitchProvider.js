import { createLogger, sanitizeSecrets } from "../../utils/logger.js";
import { runYtDlpJson, extractStreamUrlsFromInfo } from "../ytDlpHelper.js";
import {
  TWITCH_GQL_URL,
  TWITCH_CLIENT_ID,
  formatCompactNumber,
  fetchJsonWithTimeout,
} from "./mediaUtils.js";

const logger = createLogger("MediaProviders:Twitch");

export class TwitchProviderMixin {
  async _twitchGql(query, variables = {}, twitchToken = "") {
    const headers = {
      "Client-ID": TWITCH_CLIENT_ID,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    };
    if (twitchToken) {
      headers.Authorization = `OAuth ${twitchToken.trim()}`;
    }
    return fetchJsonWithTimeout(
      TWITCH_GQL_URL,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ query, variables }),
      },
      9000
    );
  }

  async getTwitchTopStreams(limit = 24, lang = "FR") {
    const cacheKey = `twitch:top:${lang}:${limit}`;
    const cached = this._getCached(cacheKey, 90_000);
    if (cached) return cached;

    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const gql = `
      query TopStreams($first: Int!, $langs: [Language!]) {
        streams(first: $first, options: { sort: VIEWER_COUNT, languages: $langs }) {
          edges {
            node {
              id
              title
              viewersCount
              previewImageURL(width: 440, height: 248)
              game { displayName }
              broadcaster {
                id
                login
                displayName
                profileImageURL(width: 70)
              }
            }
          }
        }
      }
    `;

    try {
      let resp = await this._twitchGql(gql, { first: limit, langs: lang ? [lang] : null }, accounts.twitchToken);
      let edges = resp?.data?.streams?.edges || [];
      if (edges.length === 0 && lang) {
        resp = await this._twitchGql(gql, { first: limit, langs: null }, accounts.twitchToken);
        edges = resp?.data?.streams?.edges || [];
      }

      const streams = edges
        .map((e) => e?.node)
        .filter((n) => n?.broadcaster?.login)
        .map((n) => ({
          id: n.broadcaster.login,
          login: n.broadcaster.login,
          name: n.broadcaster.displayName || n.broadcaster.login,
          title: n.title || "",
          game: n.game?.displayName || "Just Chatting",
          viewers: n.viewersCount || 0,
          viewersText: formatCompactNumber(n.viewersCount || 0),
          thumbnail: n.previewImageURL || "",
          avatar: n.broadcaster.profileImageURL || "",
          isLive: true,
          url: `https://www.twitch.tv/${n.broadcaster.login}`,
        }));

      this._setCached(cacheKey, streams);
      return streams;
    } catch (err) {
      logger.warn(`Impossible de charger le top Twitch GQL : ${err.message}`);
      return [];
    }
  }

  async getTwitchStreamsByCategory(gameName, limit = 24, lang = "FR") {
    const cleanGame = String(gameName || "").trim();
    if (!cleanGame) return this.getTwitchTopStreams(limit, lang);

    const cacheKey = `twitch:game:${cleanGame.toLowerCase()}:${lang}:${limit}`;
    const cached = this._getCached(cacheKey, 90_000);
    if (cached) return cached;

    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const gql = `
      query GameStreams($name: String!, $first: Int!) {
        game(name: $name) {
          displayName
          streams(first: $first, options: { sort: VIEWER_COUNT }) {
            edges {
              node {
                id
                title
                viewersCount
                previewImageURL(width: 440, height: 248)
                broadcaster {
                  id
                  login
                  displayName
                  profileImageURL(width: 70)
                  broadcastSettings { language }
                }
              }
            }
          }
        }
      }
    `;

    try {
      const resp = await this._twitchGql(
        gql,
        { name: cleanGame, first: Math.max(limit, 30) },
        accounts.twitchToken
      );
      const edges = resp?.data?.game?.streams?.edges || [];
      const displayGame = resp?.data?.game?.displayName || cleanGame;
      const streams = edges
        .map((e) => e?.node)
        .filter((n) => n?.broadcaster?.login)
        .map((n) => ({
          id: n.broadcaster.login,
          login: n.broadcaster.login,
          name: n.broadcaster.displayName || n.broadcaster.login,
          title: n.title || "",
          game: displayGame,
          lang: (n.broadcaster.broadcastSettings?.language || "").toUpperCase(),
          viewers: n.viewersCount || 0,
          viewersText: formatCompactNumber(n.viewersCount || 0),
          thumbnail: n.previewImageURL || "",
          avatar: n.broadcaster.profileImageURL || "",
          isLive: true,
          url: `https://www.twitch.tv/${n.broadcaster.login}`,
        }));

      // Remonte les streams FR en tête s'il y en a, tout en gardant les top mondiaux
      if (lang) {
        const pref = lang.toUpperCase();
        streams.sort((a, b) => Number(b.lang === pref) - Number(a.lang === pref) || b.viewers - a.viewers);
      }

      const finalStreams = streams.slice(0, limit);
      this._setCached(cacheKey, finalStreams);
      return finalStreams;
    } catch (err) {
      logger.warn(`Erreur catégorie Twitch "${cleanGame}" : ${err.message}`);
      return [];
    }
  }

  async getTwitchFollowedLive() {
    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    if (!accounts.twitchToken) {
      return [];
    }

    const gql = `
      query FollowedLive {
        currentUser {
          followedLiveUsers(first: 30) {
            edges {
              node {
                id
                login
                displayName
                profileImageURL(width: 70)
                stream {
                  id
                  title
                  viewersCount
                  previewImageURL(width: 440, height: 248)
                  game { displayName }
                }
              }
            }
          }
        }
      }
    `;

    try {
      const resp = await this._twitchGql(gql, {}, accounts.twitchToken);
      const edges = resp?.data?.currentUser?.followedLiveUsers?.edges || [];
      return edges
        .map((e) => e?.node)
        .filter((u) => u?.login && u?.stream)
        .map((u) => ({
          id: u.login,
          login: u.login,
          name: u.displayName || u.login,
          title: u.stream.title || "",
          game: u.stream.game?.displayName || "",
          viewers: u.stream.viewersCount || 0,
          viewersText: formatCompactNumber(u.stream.viewersCount || 0),
          thumbnail: u.stream.previewImageURL || "",
          avatar: u.profileImageURL || "",
          isLive: true,
          url: `https://www.twitch.tv/${u.login}`,
        }));
    } catch (err) {
      logger.warn(`Erreur chaînes suivies Twitch : ${err.message}`);
      return [];
    }
  }

  async searchTwitch(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) {
      return { query: "", channels: await this.getTwitchTopStreams(24, "FR") };
    }

    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });

    // Si lien direct twitch.tv/<login>
    const urlMatch = /(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([a-zA-Z0-9_]{2,30})/i.exec(q);
    if (urlMatch) {
      const login = urlMatch[1].toLowerCase();
      const ch = await this.getTwitchChannelInfo(login, accounts.twitchToken);
      return { query: q, channels: ch ? [ch] : [] };
    }

    const gql = `
      query SearchChannels($query: String!) {
        searchUsers(userQuery: $query, first: 16) {
          edges {
            node {
              id
              login
              displayName
              profileImageURL(width: 70)
              stream {
                id
                title
                viewersCount
                previewImageURL(width: 440, height: 248)
                game { displayName }
              }
            }
          }
        }
      }
    `;

    try {
      const resp = await this._twitchGql(gql, { query: q }, accounts.twitchToken);
      const edges = resp?.data?.searchUsers?.edges || [];
      const channels = edges
        .map((e) => e?.node)
        .filter((u) => u?.login)
        .map((u) => ({
          id: u.login,
          login: u.login,
          name: u.displayName || u.login,
          title: u.stream?.title || "Hors ligne",
          game: u.stream?.game?.displayName || "",
          viewers: u.stream?.viewersCount || 0,
          viewersText: u.stream ? formatCompactNumber(u.stream.viewersCount || 0) : "",
          thumbnail: u.stream?.previewImageURL || "",
          avatar: u.profileImageURL || "",
          isLive: Boolean(u.stream),
          url: `https://www.twitch.tv/${u.login}`,
        }));

      // Priorise les chaînes en live
      channels.sort((a, b) => Number(b.isLive) - Number(a.isLive) || b.viewers - a.viewers);
      return { query: q, channels };
    } catch (err) {
      logger.warn(`Erreur recherche Twitch : ${err.message}`);
      const direct = await this.getTwitchChannelInfo(q.toLowerCase().replace(/[^a-z0-9_]/g, ""), accounts.twitchToken);
      return { query: q, channels: direct ? [direct] : [] };
    }
  }

  async getTwitchChannelInfo(login, twitchToken = "") {
    if (!login) return null;
    const gql = `
      query ChannelInfo($login: String!) {
        user(login: $login) {
          id
          login
          displayName
          profileImageURL(width: 70)
          stream {
            id
            title
            viewersCount
            previewImageURL(width: 440, height: 248)
            game { displayName }
          }
        }
      }
    `;
    try {
      const resp = await this._twitchGql(gql, { login }, twitchToken);
      const u = resp?.data?.user;
      if (!u) return null;
      return {
        id: u.login,
        login: u.login,
        name: u.displayName || u.login,
        title: u.stream?.title || "Hors ligne",
        game: u.stream?.game?.displayName || "",
        viewers: u.stream?.viewersCount || 0,
        viewersText: u.stream ? formatCompactNumber(u.stream.viewersCount || 0) : "",
        thumbnail: u.stream?.previewImageURL || "",
        avatar: u.profileImageURL || "",
        isLive: Boolean(u.stream),
        url: `https://www.twitch.tv/${u.login}`,
      };
    } catch {
      return {
        id: login,
        login,
        name: login,
        title: "",
        game: "Twitch",
        viewers: 0,
        viewersText: "",
        thumbnail: "",
        avatar: "",
        isLive: true,
        url: `https://www.twitch.tv/${login}`,
      };
    }
  }

  async resolveTwitchPlayable(loginOrUrl) {
    const raw = String(loginOrUrl || "").trim();
    const url = /^https?:\/\//i.test(raw) ? raw : `https://www.twitch.tv/${raw.replace(/^@/, "")}`;
    const accounts = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const headers = {};
    if (accounts.twitchToken) {
      headers.Cookie = `auth-token=${accounts.twitchToken.trim()}`;
    }

    const info = await runYtDlpJson(url, {
      format: "best[height<=1080]/best",
      headers,
      timeoutMs: 25000,
    });
    const stream = extractStreamUrlsFromInfo(info);
    const login = info.uploader_id || info.channel_id || raw.replace(/^.*twitch\.tv\//i, "").split(/[/?]/)[0];

    return {
      id: login || stream.id || `tw-${Date.now()}`,
      type: "twitch",
      name: `${info.uploader || login} — ${stream.title}`.slice(0, 120),
      group: `Twitch · ${info.game || "Live"}`,
      logo: stream.thumbnail || "",
      url: stream.videoUrl,
      audioUrl: stream.audioUrl || "",
      sourceUrl: url,
      isLive: stream.isLive !== false,
      sourceFps: stream.fps || 0,
      durationSec: stream.durationSec || 0,
      headers: stream.headers || {},
    };
  }
}

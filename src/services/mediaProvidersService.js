import { parseLrcLyrics, generateSyncedAssFile } from "./media/mediaUtils.js";
import { TwitchProviderMixin } from "./media/twitchProvider.js";
import { YouTubeProviderMixin } from "./media/youtubeProvider.js";
import { MusicProviderMixin } from "./media/musicProvider.js";
import { VideoCatalogProviderMixin } from "./media/videoCatalogProvider.js";
import { MetadataProviderMixin, cleanMediaTitleForLookup } from "./media/metadataProvider.js";

export { parseLrcLyrics, generateSyncedAssFile, cleanMediaTitleForLookup };

function applyMixin(TargetClass, MixinClass) {
  const descriptors = Object.getOwnPropertyDescriptors(MixinClass.prototype);
  delete descriptors.constructor;
  Object.defineProperties(TargetClass.prototype, descriptors);
}

/**
 * Service unifié pour Twitch, Kick, YouTube, Spotify, Deezer, YouTube Music,
 * SoundCloud, Radios FM, ARTE.tv, Animes officiels (YouTube / France.tv) et Clips Rapides.
 * Zéro clé API requise par défaut ; supporte les comptes liés (Twitch auth-token, YouTube cookies.txt, Deezer arl).
 */
export class MediaProvidersService {
  /**
   * @param {{ stateStore: import("./stateStore.js").StateStore }} deps
   */
  constructor({ stateStore }) {
    this.stateStore = stateStore;
    this._cache = new Map();
  }

  _getCached(key, ttlMs) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > ttlMs) return null;
    return entry.data;
  }

  _setCached(key, data) {
    this._cache.set(key, { ts: Date.now(), data });
    if (this._cache.size > 150) {
      const oldestKey = this._cache.keys().next().value;
      this._cache.delete(oldestKey);
    }
  }
}

applyMixin(MediaProvidersService, TwitchProviderMixin);
applyMixin(MediaProvidersService, YouTubeProviderMixin);
applyMixin(MediaProvidersService, MusicProviderMixin);
applyMixin(MediaProvidersService, VideoCatalogProviderMixin);
applyMixin(MediaProvidersService, MetadataProviderMixin);

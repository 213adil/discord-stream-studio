import EventEmitter from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createLogger } from "../utils/logger.js";
import { hasEmbeddedCredentials } from "../utils/urlSecurity.js";
import { isBlockedLocalFolderPath } from "./localLibraryService.js";

const logger = createLogger("StateStore");
const DATA_DIR = path.resolve(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "panel-state.json");
const MAX_EVENTS = 120;
const MAX_RESUME_ENTRIES = 100;
const MAX_HISTORY_ENTRIES = 24;
const MAX_SCHEDULES = 50;

export const DEFAULT_LOGO_MASK = {
  enabled: false,
  zones: ["top-right"],
  boxColor: "#000000",
  text: "",
  textColor: "#ffffff",
  widthPct: 16,
  heightPct: 9,
};

export const DEFAULT_SCREEN_TEXT = {
  enabled: false,
  text: "",
  position: "bottom", // "top" | "bottom" | "top-left" | "top-right" | "bottom-left" | "bottom-right"
  sizePct: 3.5,
  textColor: "#ffffff",
  bgColor: "#000000",
  bgOpacity: 0.65,
  scrolling: false,
};

const ALLOWED_SETTINGS_KEYS = new Set([
  "botName",
  "prefix",
  "volume",
  "vodAudioLang",
  "vodSubtitleLang",
  "autoNextEpisode",
  "autoNextYoutube",
  "autoMusicRadio",
  "musicLyrics",
  "musicAudioOnly",
  "autoSportFps",
  "autoGamingFps",
  "pauseIntermissionScreen",
  "autoFreezeFallback",
  "uiTheme",
  "watchPartyEnabled",
  "autoStopEmptyMinutes",
  "discordPresence",
  "discordIdleStatus",
  "discordIdleActivityType",
  "discordIdleActivityText",
  "lanAccessEnabled",
  "logoMask",
  "screenText",
]);

const BACKUP_FORBIDDEN_SETTINGS = new Set(["lanAccessEnabled", "watchPartyEnabled"]);

/**
 * Stockage JSON léger et persistant pour le panel web :
 * - Favoris (chaînes, films, séries)
 * - Accès utilisateurs Discord supplémentaires (en plus de OWNER_ID)
 * - Paramètres (nom, préfixe, volume, préférences VOD, masquage logo, texte à l'écran, automatisations)
 * - Positions de reprise VOD (films & épisodes)
 * - Historique « Continuer la lecture / Récents »
 * - Programmations planifiées (Scheduler)
 * - Journal d'événements horodatés (Discord / Panel / Auto)
 */
export class StateStore extends EventEmitter {
  /**
   * @param {import("../config/config.js").config} appConfig
   * @param {{ dataDir?: string, stateFile?: string }} [options]
   */
  constructor(appConfig, options = {}) {
    super();
    this.setMaxListeners(50);
    this.appConfig = appConfig;
    this._stateFile = options.stateFile
      ? path.resolve(options.stateFile)
      : options.dataDir
        ? path.join(path.resolve(options.dataDir), "panel-state.json")
        : STATE_FILE;
    this._dataDir = path.dirname(this._stateFile);

    this.data = {
      favorites: [],
      accessList: [],
      settings: {
        botName: "",
        prefix: appConfig.discord.prefix,
        volume: 100,
        vodAudioLang: "fr",
        vodSubtitleLang: "off",
        autoNextEpisode: true,
        autoNextYoutube: true,
        autoMusicRadio: true,
        musicLyrics: true,
        musicAudioOnly: true,
        autoSportFps: false,
        autoGamingFps: true,
        pauseIntermissionScreen: true,
        autoFreezeFallback: true,
        uiTheme: "default",
        watchPartyEnabled: false,
        autoStopEmptyMinutes: 0,
        discordPresence: true,
        discordIdleStatus: "online",
        discordIdleActivityType: "WATCHING",
        discordIdleActivityText: "",
        lanAccessEnabled: false,
        logoMask: { ...DEFAULT_LOGO_MASK },
        screenText: { ...DEFAULT_SCREEN_TEXT },
      },
      resumePositions: {},
      history: [],
      schedules: [],
      savedPlaylists: [],
      quickDeck: [],
      iptvProfiles: [],
      mediaAccounts: {
        twitchToken: "",
        youtubeCookies: "",
        deezerArl: "",
        debridProvider: "",
        debridApiKey: "",
      },
      mediaFavorites: {
        twitch: [],
        youtube: [],
        kick: [],
      },
      mediaHistory: {
        twitch: [],
        youtube: [],
        music: [],
        kick: [],
        clips: [],
      },
      localFolders: [],
      stats: {
        sinceIso: new Date().toISOString(),
        totalPlays: 0,
        totalSeconds: 0,
        byPlatform: {},
        topItems: {},
        dailySec: {},
      },
      auth: {
        enabled: false,
        username: "admin",
        passwordHash: "",
        passwordSalt: "",
        sessionSecret: "",
      },
      events: [],
    };

    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this._stateFile)) return;
      const raw = fs.readFileSync(this._stateFile, "utf8");
      const parsed = JSON.parse(raw);

      if (Array.isArray(parsed.favorites)) {
        this.data.favorites = parsed.favorites.filter((x) => typeof x === "string");
      }
      if (Array.isArray(parsed.accessList)) {
        this.data.accessList = parsed.accessList.filter(
          (u) => u && typeof u.id === "string" && /^\d{17,20}$/.test(u.id)
        );
      }
      if (parsed.settings && typeof parsed.settings === "object") {
        this.data.settings = {
          ...this.data.settings,
          ...parsed.settings,
          logoMask: {
            ...DEFAULT_LOGO_MASK,
            ...(parsed.settings.logoMask || {}),
          },
          screenText: {
            ...DEFAULT_SCREEN_TEXT,
            ...(parsed.settings.screenText || {}),
          },
        };
      }
      if (parsed.resumePositions && typeof parsed.resumePositions === "object") {
        this.data.resumePositions = parsed.resumePositions;
      }
      if (Array.isArray(parsed.history)) {
        this.data.history = parsed.history.slice(0, MAX_HISTORY_ENTRIES);
      }
      if (Array.isArray(parsed.schedules)) {
        this.data.schedules = parsed.schedules.slice(0, MAX_SCHEDULES);
      }
      if (Array.isArray(parsed.savedPlaylists)) {
        this.data.savedPlaylists = parsed.savedPlaylists.slice(0, 30);
      }
      if (Array.isArray(parsed.quickDeck)) {
        this.data.quickDeck = parsed.quickDeck.slice(0, 12);
      }
      if (Array.isArray(parsed.iptvProfiles)) {
        this.data.iptvProfiles = parsed.iptvProfiles.slice(0, 20);
      }
      if (parsed.mediaAccounts && typeof parsed.mediaAccounts === "object") {
        this.data.mediaAccounts = { ...this.data.mediaAccounts, ...parsed.mediaAccounts };
      }
      if (parsed.mediaFavorites && typeof parsed.mediaFavorites === "object") {
        this.data.mediaFavorites = {
          twitch: Array.isArray(parsed.mediaFavorites.twitch) ? parsed.mediaFavorites.twitch.slice(0, 100) : [],
          youtube: Array.isArray(parsed.mediaFavorites.youtube) ? parsed.mediaFavorites.youtube.slice(0, 100) : [],
          kick: Array.isArray(parsed.mediaFavorites.kick) ? parsed.mediaFavorites.kick.slice(0, 100) : [],
        };
      }
      if (parsed.mediaHistory && typeof parsed.mediaHistory === "object") {
        this.data.mediaHistory = {
          twitch: Array.isArray(parsed.mediaHistory.twitch) ? parsed.mediaHistory.twitch.slice(0, 40) : [],
          youtube: Array.isArray(parsed.mediaHistory.youtube) ? parsed.mediaHistory.youtube.slice(0, 40) : [],
          music: Array.isArray(parsed.mediaHistory.music) ? parsed.mediaHistory.music.slice(0, 60) : [],
          kick: Array.isArray(parsed.mediaHistory.kick) ? parsed.mediaHistory.kick.slice(0, 40) : [],
          clips: Array.isArray(parsed.mediaHistory.clips) ? parsed.mediaHistory.clips.slice(0, 50) : [],
        };
      }
      if (Array.isArray(parsed.localFolders)) {
        this.data.localFolders = parsed.localFolders.filter((x) => typeof x === "string" && x.trim()).slice(0, 20);
      }
      if (parsed.stats && typeof parsed.stats === "object") {
        this.data.stats = {
          sinceIso: parsed.stats.sinceIso || new Date().toISOString(),
          totalPlays: Number(parsed.stats.totalPlays) || 0,
          totalSeconds: Number(parsed.stats.totalSeconds) || 0,
          byPlatform: parsed.stats.byPlatform && typeof parsed.stats.byPlatform === "object" ? parsed.stats.byPlatform : {},
          topItems: parsed.stats.topItems && typeof parsed.stats.topItems === "object" ? parsed.stats.topItems : {},
          dailySec: parsed.stats.dailySec && typeof parsed.stats.dailySec === "object" ? parsed.stats.dailySec : {},
        };
      }
      if (parsed.auth && typeof parsed.auth === "object") {
        this.data.auth = { ...this.data.auth, ...parsed.auth };
      }
      if (Array.isArray(parsed.events)) {
        this.data.events = parsed.events.slice(0, MAX_EVENTS);
      }

      // Pré-remplit les stats à partir de l'historique existant au premier démarrage
      if ((this.data.stats.totalPlays || 0) === 0) {
        this._seedStatsFromHistory();
      }
    } catch (err) {
      logger.warn(`Impossible de charger panel-state.json (réinitialisé) : ${err.message}`);
    }
  }

  _save() {
    try {
      if (!fs.existsSync(this._dataDir)) {
        fs.mkdirSync(this._dataDir, { recursive: true });
      }
      fs.writeFileSync(this._stateFile, JSON.stringify(this.data, null, 2), "utf8");
    } catch (err) {
      logger.error(`Erreur sauvegarde panel-state.json : ${err.message}`);
    }
  }

  // --- Favoris ---

  getFavorites() {
    return [...this.data.favorites];
  }

  toggleFavorite(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return { favorited: false, favorites: this.getFavorites() };

    const idx = this.data.favorites.indexOf(cleanKey);
    let favorited;
    if (idx === -1) {
      this.data.favorites.unshift(cleanKey);
      favorited = true;
    } else {
      this.data.favorites.splice(idx, 1);
      favorited = false;
    }

    this._save();
    this.emit("favorites", this.getFavorites());
    return { favorited, favorites: this.getFavorites() };
  }

  // --- Reprise VOD ---

  getResumePosition(mediaKey) {
    if (!mediaKey) return null;
    return this.data.resumePositions[mediaKey] || null;
  }

  getAllResumePositions() {
    return { ...this.data.resumePositions };
  }

  saveResumePosition(mediaKey, { positionSec, durationSec = 0, name = "" }) {
    if (!mediaKey || !Number.isFinite(positionSec)) return;
    const pos = Math.max(0, Math.floor(positionSec));
    const dur = Math.floor(durationSec || 0);

    // Synchronise aussi l'entrée correspondante dans l'historique récent
    const histEntry = this.data.history.find((h) => h.key === mediaKey);
    if (histEntry) {
      histEntry.positionSec = pos;
      if (dur > 0) histEntry.durationSec = dur;
      histEntry.watchedAt = new Date().toISOString();
    }

    // Si on est tout au début (<15s) ou à la fin (>95%), on nettoie l'entrée de reprise
    if (pos < 15 || (dur > 60 && pos / dur >= 0.95)) {
      if (this.data.resumePositions[mediaKey]) {
        delete this.data.resumePositions[mediaKey];
      }
      if (histEntry && dur > 60 && pos / dur >= 0.95) {
        histEntry.positionSec = 0;
        histEntry.completed = true;
      }
      this._save();
      if (histEntry) this.emit("history", this.getHistory());
      return;
    }

    this.data.resumePositions[mediaKey] = {
      positionSec: pos,
      durationSec: dur,
      name,
      updatedAt: new Date().toISOString(),
    };

    const keys = Object.keys(this.data.resumePositions);
    if (keys.length > MAX_RESUME_ENTRIES) {
      keys
        .sort(
          (a, b) =>
            new Date(this.data.resumePositions[a].updatedAt).getTime() -
            new Date(this.data.resumePositions[b].updatedAt).getTime()
        )
        .slice(0, keys.length - MAX_RESUME_ENTRIES)
        .forEach((k) => delete this.data.resumePositions[k]);
    }

    this._save();
    if (histEntry) this.emit("history", this.getHistory());
  }

  // --- Historique « Continuer la lecture / Récents » ---

  getHistory() {
    return this.data.history.map((item) => {
      const saved = this.data.resumePositions[item.key];
      return {
        ...item,
        positionSec: saved?.positionSec ?? item.positionSec ?? 0,
        durationSec: saved?.durationSec || item.durationSec || 0,
      };
    });
  }

  recordHistory(entry) {
    if (!entry || !entry.key || !entry.name) return this.getHistory();

    const existing = this.data.history.find((h) => h.key === entry.key);
    this.data.history = this.data.history.filter((h) => h.key !== entry.key);

    const record = {
      key: String(entry.key),
      type: entry.type || "live",
      id: String(entry.id || ""),
      name: String(entry.name),
      group: String(entry.group || ""),
      logo: String(entry.logo || ""),
      url: entry.type === "episode" || entry.type === "custom" ? String(entry.url || "") : "",
      isVod: Boolean(entry.isVod),
      positionSec: Math.max(0, Math.floor(entry.positionSec ?? existing?.positionSec ?? 0)),
      durationSec: Math.max(0, Math.floor(entry.durationSec ?? existing?.durationSec ?? 0)),
      seriesContext: entry.seriesContext || existing?.seriesContext || null,
      watchedAt: new Date().toISOString(),
    };

    this.data.history.unshift(record);
    if (this.data.history.length > MAX_HISTORY_ENTRIES) {
      this.data.history.length = MAX_HISTORY_ENTRIES;
    }

    this._save();
    this.emit("history", this.getHistory());
    return this.getHistory();
  }

  removeHistory(key) {
    const before = this.data.history.length;
    this.data.history = this.data.history.filter((h) => h.key !== key);
    if (this.data.resumePositions[key]) {
      delete this.data.resumePositions[key];
    }
    if (this.data.history.length !== before) {
      this._save();
      this.emit("history", this.getHistory());
    }
    return this.getHistory();
  }

  clearHistory() {
    this.data.history = [];
    this._save();
    this.emit("history", []);
    return [];
  }

  // --- Programmations planifiées (Scheduler) ---

  getSchedules() {
    return [...this.data.schedules];
  }

  addSchedule(item) {
    if (this.data.schedules.length >= MAX_SCHEDULES) {
      throw new Error(`Limite de ${MAX_SCHEDULES} programmations atteinte.`);
    }

    const schedule = {
      id: `sch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label: String(item.label || item.channelName || "Diffusion programmée").slice(0, 80),
      channelType: item.channelType || "live",
      channelId: String(item.channelId || ""),
      channelName: String(item.channelName || ""),
      customUrl: String(item.customUrl || ""),
      runAtIso: String(item.runAtIso),
      repeatDaily: Boolean(item.repeatDaily),
      guildId: item.guildId ? String(item.guildId) : "",
      voiceChannelId: item.voiceChannelId ? String(item.voiceChannelId) : "",
      voiceLabel: String(item.voiceLabel || "Mon salon vocal"),
      enabled: item.enabled !== false,
      lastRunAt: null,
      createdAt: new Date().toISOString(),
    };

    this.data.schedules.push(schedule);
    this.data.schedules.sort((a, b) => new Date(a.runAtIso).getTime() - new Date(b.runAtIso).getTime());
    this._save();
    this.emit("schedules", this.getSchedules());
    return schedule;
  }

  updateSchedule(id, patch) {
    const idx = this.data.schedules.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    this.data.schedules[idx] = { ...this.data.schedules[idx], ...patch };
    this.data.schedules.sort((a, b) => new Date(a.runAtIso).getTime() - new Date(b.runAtIso).getTime());
    this._save();
    this.emit("schedules", this.getSchedules());
    return this.data.schedules[idx];
  }

  removeSchedule(id) {
    const before = this.data.schedules.length;
    this.data.schedules = this.data.schedules.filter((s) => s.id !== id);
    if (this.data.schedules.length !== before) {
      this._save();
      this.emit("schedules", this.getSchedules());
    }
    return this.getSchedules();
  }

  // --- Accès utilisateurs ---

  getAccessList() {
    return [...this.data.accessList];
  }

  isUserAuthorized(userId) {
    if (userId === this.appConfig.discord.ownerId) return true;
    return this.data.accessList.some((u) => u.id === userId);
  }

  addAccess({ id, label, role = "user" }) {
    const cleanId = String(id || "").trim();
    if (!/^\d{17,20}$/.test(cleanId)) {
      throw new Error("ID Discord invalide (17 à 20 chiffres requis).");
    }
    if (cleanId === this.appConfig.discord.ownerId) {
      throw new Error("Cet ID est déjà le propriétaire principal.");
    }
    const cleanRole = role === "admin" ? "admin" : "user";
    const cleanLabel = String(label || "").trim().slice(0, 40) || `Utilisateur ${cleanId.slice(-4)}`;

    const existing = this.data.accessList.find((u) => u.id === cleanId);
    if (existing) {
      existing.role = cleanRole;
      if (label) existing.label = cleanLabel;
    } else {
      if (this.data.accessList.length >= 100) {
        throw new Error("Limite de 100 accès directs atteinte.");
      }
      this.data.accessList.push({
        id: cleanId,
        label: cleanLabel,
        role: cleanRole,
        addedAt: new Date().toISOString(),
      });
    }

    this._save();
    this.emit("access", this.getAccessList());
    return this.getAccessList();
  }

  removeAccess(userId) {
    const before = this.data.accessList.length;
    this.data.accessList = this.data.accessList.filter((u) => u.id !== userId);
    if (this.data.accessList.length !== before) {
      this._save();
      this.emit("access", this.getAccessList());
    }
    return this.getAccessList();
  }

  // --- Paramètres ---

  getSettings() {
    return {
      ...this.data.settings,
      logoMask: { ...DEFAULT_LOGO_MASK, ...(this.data.settings.logoMask || {}) },
      screenText: { ...DEFAULT_SCREEN_TEXT, ...(this.data.settings.screenText || {}) },
    };
  }

  updateSettings(partial) {
    if (!partial || typeof partial !== "object") return this.getSettings();
    const filtered = {};
    for (const [k, v] of Object.entries(partial)) {
      if (ALLOWED_SETTINGS_KEYS.has(k)) {
        filtered[k] = v;
      }
    }
    const next = { ...this.data.settings, ...filtered };
    if (filtered.logoMask && typeof filtered.logoMask === "object") {
      next.logoMask = {
        ...DEFAULT_LOGO_MASK,
        ...(this.data.settings.logoMask || {}),
        ...filtered.logoMask,
      };
    }
    if (filtered.screenText && typeof filtered.screenText === "object") {
      next.screenText = {
        ...DEFAULT_SCREEN_TEXT,
        ...(this.data.settings.screenText || {}),
        ...filtered.screenText,
      };
    }
    this.data.settings = next;
    this._save();
    this.emit("settings", this.getSettings());
    return this.getSettings();
  }

  // --- Authentification Panel (Utilisateur / Mot de passe) ---

  getAuthConfig() {
    return { ...this.data.auth };
  }

  updateAuthConfig(patch) {
    this.data.auth = { ...this.data.auth, ...patch };
    this._save();
    return this.getAuthConfig();
  }

  // --- Profils Multi-Sources IPTV ---

  getIptvProfiles({ includeSecrets = false } = {}) {
    return this.data.iptvProfiles.map((p) => {
      if (includeSecrets) return { ...p };
      return {
        id: p.id,
        name: p.name,
        mode: p.mode,
        xtreamHost: p.xtreamHost || "",
        xtreamUsername: p.xtreamUsername || "",
        m3uUrlMasked: p.m3uUrl ? `${p.m3uUrl.slice(0, 28)}…` : "",
        active: Boolean(p.active),
        createdAt: p.createdAt,
      };
    });
  }

  getIptvProfileById(id) {
    return this.data.iptvProfiles.find((p) => p.id === id) || null;
  }

  addIptvProfile(profile) {
    if (this.data.iptvProfiles.length >= 20) {
      throw new Error("Limite de 20 profils IPTV atteinte.");
    }
    const mode = profile.mode === "m3u" ? "m3u" : "xtream";
    const name = String(profile.name || "").trim().slice(0, 50);
    if (!name) throw new Error("Nom du profil IPTV requis.");

    const entry = {
      id: `prof-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      mode,
      xtreamHost: mode === "xtream" ? String(profile.xtreamHost || "").trim().replace(/\/+$/, "") : "",
      xtreamUsername: mode === "xtream" ? String(profile.xtreamUsername || "").trim() : "",
      xtreamPassword: mode === "xtream" ? String(profile.xtreamPassword || "").trim() : "",
      m3uUrl: mode === "m3u" ? String(profile.m3uUrl || "").trim() : "",
      active: false,
      createdAt: new Date().toISOString(),
    };

    if (mode === "xtream" && (!entry.xtreamHost || !entry.xtreamUsername || !entry.xtreamPassword)) {
      throw new Error("Hôte, identifiant et mot de passe Xtream requis.");
    }
    if (mode === "m3u" && !entry.m3uUrl) {
      throw new Error("URL de la playlist M3U requise.");
    }

    this.data.iptvProfiles.push(entry);
    this._save();
    return this.getIptvProfiles();
  }

  setActiveIptvProfile(id) {
    for (const p of this.data.iptvProfiles) {
      p.active = p.id === id;
    }
    this._save();
    return this.getIptvProfiles();
  }

  removeIptvProfile(id) {
    this.data.iptvProfiles = this.data.iptvProfiles.filter((p) => p.id !== id);
    this._save();
    return this.getIptvProfiles();
  }

  // --- Comptes Médias (Twitch, YouTube, Deezer) ---

  getMediaAccounts({ includeSecrets = false } = {}) {
    const a = this.data.mediaAccounts || {};
    if (includeSecrets) {
      return {
        twitchToken: a.twitchToken || "",
        youtubeCookies: a.youtubeCookies || "",
        deezerArl: a.deezerArl || "",
        debridProvider: a.debridProvider || "",
        debridApiKey: a.debridApiKey || "",
      };
    }
    return {
      twitchLinked: Boolean(a.twitchToken && a.twitchToken.trim().length >= 10),
      youtubeLinked: Boolean(a.youtubeCookies && a.youtubeCookies.trim().length >= 20),
      deezerLinked: Boolean(a.deezerArl && a.deezerArl.trim().length >= 10),
      debridProvider: a.debridProvider || "",
      debridLinked: Boolean(a.debridProvider && a.debridApiKey && a.debridApiKey.trim().length >= 10),
    };
  }

  updateMediaAccounts(patch) {
    const next = { ...(this.data.mediaAccounts || {}) };
    if (typeof patch.twitchToken === "string") {
      let tw = patch.twitchToken.trim();
      // Si l'utilisateur colle un export cookies.txt complet, extrait uniquement auth-token
      if (tw.includes("\t") || tw.includes("\n")) {
        const m = /twitch\.tv\t[^\r\n]*\tauth-token\t([^\s\r\n]+)/i.exec(tw);
        tw = m ? m[1].trim() : "";
      }
      next.twitchToken = tw;
    }
    if (typeof patch.youtubeCookies === "string") {
      const rawYt = patch.youtubeCookies.trim();
      if (!rawYt) {
        next.youtubeCookies = "";
      } else {
        // Filtre strictement les lignes YouTube / auth Google-YouTube (évite de stocker Gmail/Discord/etc.)
        const allowedGoogle = new Set([
          "SID", "HSID", "SSID", "APISID", "SAPISID", "SIDCC",
          "__Secure-1PSID", "__Secure-3PSID", "__Secure-1PAPISID", "__Secure-3PAPISID",
          "__Secure-1PSIDTS", "__Secure-3PSIDTS", "__Secure-1PSIDCC", "__Secure-3PSIDCC",
          "LOGIN_INFO", "PREF", "CONSENT", "SOCS", "AEC", "NID",
        ]);
        const kept = ["# Netscape HTTP Cookie File", ""];
        for (const line of rawYt.split(/\r?\n/)) {
          if (!line || line.startsWith("#")) continue;
          const cols = line.split("\t");
          if (cols.length < 7) continue;
          const d = cols[0].toLowerCase();
          if (
            d === ".youtube.com" ||
            d === "www.youtube.com" ||
            d === "music.youtube.com" ||
            d === "youtube.com" ||
            (d === ".google.com" && allowedGoogle.has(cols[5]))
          ) {
            kept.push(line);
          }
        }
        next.youtubeCookies = kept.length > 2 ? `${kept.join("\n")}\n` : rawYt;
      }
    }
    if (typeof patch.deezerArl === "string") next.deezerArl = patch.deezerArl.trim();
    if (typeof patch.debridProvider === "string") {
      const p = patch.debridProvider.toLowerCase().trim();
      next.debridProvider = ["realdebrid", "alldebrid", "torbox"].includes(p) ? p : "";
    }
    if (typeof patch.debridApiKey === "string") {
      next.debridApiKey = patch.debridApiKey.trim();
    }
    this.data.mediaAccounts = next;
    this._save();
    return this.getMediaAccounts({ includeSecrets: false });
  }

  // --- Favoris & Historique par plateforme (Twitch, YouTube, Musique) ---

  getMediaFavorites(platform) {
    return [...(this.data.mediaFavorites?.[platform] || [])];
  }

  toggleMediaFavorite(platform, item) {
    if (!["twitch", "youtube", "kick"].includes(platform) || !item?.id) return { favorited: false, list: [] };
    const list = this.data.mediaFavorites[platform] || [];
    const idx = list.findIndex((x) => String(x.id) === String(item.id));
    let favorited;
    if (idx === -1) {
      list.unshift({ ...item, savedAt: new Date().toISOString() });
      if (list.length > 100) list.length = 100;
      favorited = true;
    } else {
      list.splice(idx, 1);
      favorited = false;
    }
    this.data.mediaFavorites[platform] = list;
    this._save();
    return { favorited, list: [...list] };
  }

  getMediaHistory(platform) {
    return [...(this.data.mediaHistory?.[platform] || [])];
  }

  recordMediaHistory(platform, item) {
    if (!["twitch", "youtube", "music", "kick", "clips"].includes(platform) || !item?.id) return;
    const maxLen = platform === "music" ? 60 : platform === "clips" ? 50 : 40;
    const list = (this.data.mediaHistory[platform] || []).filter(
      (x) => String(x.id) !== String(item.id)
    );
    list.unshift({ ...item, watchedAt: new Date().toISOString() });
    if (list.length > maxLen) list.length = maxLen;
    this.data.mediaHistory[platform] = list;
    this._save();
  }

  clearMediaHistory(platform) {
    if (!["twitch", "youtube", "music", "kick", "clips"].includes(platform)) return [];
    this.data.mediaHistory[platform] = [];
    this._save();
    return [];
  }

  // --- Dossiers Vidéothèque Locale ---

  getLocalFolders() {
    return [...(this.data.localFolders || [])];
  }

  addLocalFolder(folderPath) {
    const clean = String(folderPath || "").trim();
    if (!clean) return this.getLocalFolders();
    const exists = (this.data.localFolders || []).some((p) => p.toLowerCase() === clean.toLowerCase());
    if (!exists) {
      this.data.localFolders = [...(this.data.localFolders || []), clean].slice(0, 20);
      this._save();
    }
    return this.getLocalFolders();
  }

  removeLocalFolder(folderPath) {
    const clean = String(folderPath || "").trim().toLowerCase();
    this.data.localFolders = (this.data.localFolders || []).filter((p) => p.toLowerCase() !== clean);
    this._save();
    return this.getLocalFolders();
  }

  // --- Playlists Personnalisées sauvegardées ---

  getSavedPlaylists() {
    return (this.data.savedPlaylists || []).map((p) => ({
      ...p,
      items: Array.isArray(p.items) ? [...p.items] : [],
    }));
  }

  savePlaylist({ name, items }) {
    const cleanName = String(name || "").trim().slice(0, 60);
    if (!cleanName) throw new Error("Nom de playlist requis.");
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("Ajoutez au moins 1 média dans la file avant de sauvegarder.");
    }
    if (this.data.savedPlaylists.length >= 30) {
      throw new Error("Limite de 30 playlists personnalisées atteinte.");
    }

    const entry = {
      id: `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: cleanName,
      items: items.slice(0, 100),
      createdAt: new Date().toISOString(),
    };

    this.data.savedPlaylists.unshift(entry);
    this._save();
    this.emit("playlists", this.getSavedPlaylists());
    return this.getSavedPlaylists();
  }

  getSavedPlaylistById(id) {
    return (this.data.savedPlaylists || []).find((p) => p.id === id) || null;
  }

  deleteSavedPlaylist(id) {
    const before = this.data.savedPlaylists.length;
    this.data.savedPlaylists = this.data.savedPlaylists.filter((p) => p.id !== id);
    if (this.data.savedPlaylists.length !== before) {
      this._save();
      this.emit("playlists", this.getSavedPlaylists());
    }
    return this.getSavedPlaylists();
  }

  // --- Journal d'événements ---

  getEvents() {
    return [...this.data.events];
  }

  recordEvent({ type, title, details = "", source = "panel" }) {
    const evt = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      type,
      title,
      details,
      source,
    };

    this.data.events.unshift(evt);
    if (this.data.events.length > MAX_EVENTS) {
      this.data.events.length = MAX_EVENTS;
    }

    this._save();
    this.emit("event", evt);
    return evt;
  }

  // --- 📊 Statistiques (« Wrapped » perso) ---

  _resolveStatPlatform(channel) {
    if (!channel) return "live";
    if (channel.isRadio || channel.provider === "radio") return "radio";
    if (channel.isMusic || channel.type === "music") return "music";
    if (channel.provider === "arte") return "arte";
    if (channel.provider === "francetv") return "francetv";
    if (channel.provider === "debrid") return "debrid";
    if (channel.provider === "clip") return "clip";
    if (channel.provider === "local") return "local";
    if (channel.type === "kick" || channel.provider === "kick") return "kick";
    if (channel.type === "twitch") return "twitch";
    if (channel.type === "youtube") return "youtube";
    if (channel.type === "episode") return "series";
    if (channel.type === "vod") return "vod";
    return "live";
  }

  _seedStatsFromHistory() {
    const st = this.data.stats;
    let added = 0;
    const addSeed = (key, name, platform, group = "", logo = "", secs = 60, dateIso = "") => {
      if (!key || !name) return;
      st.totalPlays += 1;
      st.totalSeconds += secs;
      const bp = st.byPlatform[platform] || { plays: 0, seconds: 0 };
      bp.plays += 1;
      bp.seconds += secs;
      st.byPlatform[platform] = bp;

      const item = st.topItems[key] || { key, name, platform, group, logo, plays: 0, seconds: 0, lastPlayedAt: dateIso || new Date().toISOString() };
      item.plays += 1;
      item.seconds += secs;
      st.topItems[key] = item;

      const dayKey = (dateIso || new Date().toISOString()).slice(0, 10);
      st.dailySec[dayKey] = (st.dailySec[dayKey] || 0) + secs;
      added += 1;
    };

    for (const h of this.data.history || []) {
      const plat = h.type === "episode" ? "series" : h.type === "vod" ? "vod" : "live";
      addSeed(h.key, h.name, plat, h.group || "", h.logo || "", Math.max(120, Number(h.positionSec) || 180), h.watchedAt);
    }
    for (const m of this.data.mediaHistory?.music || []) {
      const label = m.artist ? `${m.artist} — ${m.title}` : m.title;
      addSeed(`music:${m.id}`, label, "music", (m.provider || "music").toUpperCase(), m.cover || "", Number(m.durationSec) || 180, m.watchedAt);
    }
    for (const t of this.data.mediaHistory?.twitch || []) {
      addSeed(`twitch:${t.id}`, t.name || t.title, "twitch", t.game || "Twitch", t.avatar || t.thumbnail || "", 300, t.watchedAt);
    }
    for (const y of this.data.mediaHistory?.youtube || []) {
      addSeed(`youtube:${y.id}`, y.title, "youtube", y.channelName || "YouTube", y.thumbnail || "", 240, y.watchedAt);
    }
    for (const k of this.data.mediaHistory?.kick || []) {
      addSeed(`kick:${k.id}`, k.name || k.title, "kick", k.game || "Kick", k.avatar || k.thumbnail || "", 300, k.watchedAt);
    }
    if (added > 0) {
      this._save();
    }
  }

  recordPlaybackStart(channel) {
    if (!channel?.name) return;
    const st = this.data.stats;
    const platform = this._resolveStatPlatform(channel);
    const key = `${platform}:${channel.id || channel.name}`;

    st.totalPlays = (st.totalPlays || 0) + 1;
    const bp = st.byPlatform[platform] || { plays: 0, seconds: 0 };
    bp.plays += 1;
    st.byPlatform[platform] = bp;

    const existing = st.topItems[key] || {
      key,
      name: channel.name,
      platform,
      group: channel.group || "",
      logo: channel.logo || "",
      plays: 0,
      seconds: 0,
      lastPlayedAt: new Date().toISOString(),
    };
    existing.name = channel.name;
    if (channel.logo) existing.logo = channel.logo;
    if (channel.group) existing.group = channel.group;
    existing.plays += 1;
    existing.lastPlayedAt = new Date().toISOString();
    st.topItems[key] = existing;

    // Plafonne topItems à 250 entrées (garde les plus écoutés/récents)
    const keys = Object.keys(st.topItems);
    if (keys.length > 250) {
      keys
        .sort((a, b) => (st.topItems[b].seconds + st.topItems[b].plays * 60) - (st.topItems[a].seconds + st.topItems[a].plays * 60))
        .slice(250)
        .forEach((k) => delete st.topItems[k]);
    }

    this._save();
  }

  recordPlaybackSeconds(channel, deltaSec = 15) {
    const sec = Math.max(0, Math.round(Number(deltaSec) || 0));
    if (!channel?.name || sec <= 0) return;

    const st = this.data.stats;
    const platform = this._resolveStatPlatform(channel);
    const key = `${platform}:${channel.id || channel.name}`;
    const today = new Date().toISOString().slice(0, 10);

    st.totalSeconds = (st.totalSeconds || 0) + sec;
    const bp = st.byPlatform[platform] || { plays: 0, seconds: 0 };
    bp.seconds += sec;
    st.byPlatform[platform] = bp;

    const item = st.topItems[key] || {
      key,
      name: channel.name,
      platform,
      group: channel.group || "",
      logo: channel.logo || "",
      plays: 1,
      seconds: 0,
      lastPlayedAt: new Date().toISOString(),
    };
    item.seconds += sec;
    item.lastPlayedAt = new Date().toISOString();
    st.topItems[key] = item;

    st.dailySec[today] = (st.dailySec[today] || 0) + sec;
    // Garde les 35 derniers jours
    const days = Object.keys(st.dailySec).sort();
    if (days.length > 35) {
      days.slice(0, days.length - 35).forEach((d) => delete st.dailySec[d]);
    }

    this._save();
  }

  getStatsSnapshot() {
    const st = this.data.stats || {
      sinceIso: new Date().toISOString(),
      totalPlays: 0,
      totalSeconds: 0,
      byPlatform: {},
      topItems: {},
      dailySec: {},
    };

    const allItems = Object.values(st.topItems || {});
    const sortScore = (a, b) => (b.seconds || 0) - (a.seconds || 0) || (b.plays || 0) - (a.plays || 0);

    const topOverall = [...allItems].sort(sortScore).slice(0, 12);
    const topMusic = allItems.filter((x) => x.platform === "music" || x.platform === "radio").sort(sortScore).slice(0, 8);
    const topVideo = allItems
      .filter((x) => ["live", "vod", "series", "twitch", "kick", "youtube", "arte", "francetv", "debrid", "local"].includes(x.platform))
      .sort(sortScore)
      .slice(0, 8);

    // 14 derniers jours (barres journalières)
    const daily14 = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const iso = d.toISOString().slice(0, 10);
      daily14.push({
        date: iso,
        label: d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" }),
        seconds: Number(st.dailySec?.[iso] || 0),
      });
    }

    const platforms = Object.entries(st.byPlatform || {})
      .map(([platform, v]) => ({
        platform,
        plays: Number(v.plays || 0),
        seconds: Number(v.seconds || 0),
      }))
      .sort((a, b) => b.seconds - a.seconds || b.plays - a.plays);

    return {
      sinceIso: st.sinceIso,
      totalPlays: Number(st.totalPlays || 0),
      totalSeconds: Number(st.totalSeconds || 0),
      platforms,
      topOverall,
      topMusic,
      topVideo,
      daily14,
    };
  }

  resetStats() {
    this.data.stats = {
      sinceIso: new Date().toISOString(),
      totalPlays: 0,
      totalSeconds: 0,
      byPlatform: {},
      topItems: {},
      dailySec: {},
    };
    this._save();
    return this.getStatsSnapshot();
  }

  // --- 🎛️ Stream Deck Web (Raccourcis rapides 1-tap) ---

  getQuickDeck() {
    return Array.isArray(this.data.quickDeck) ? [...this.data.quickDeck] : [];
  }

  saveQuickDeckItem(item) {
    if (!item || typeof item !== "object") {
      throw new Error("Raccourci invalide.");
    }
    const label = String(item.label || "").trim().slice(0, 36);
    if (!label) throw new Error("Nom du raccourci requis.");
    const kind = ["iptv", "url", "platform", "playlist", "action"].includes(item.kind) ? item.kind : "iptv";
    const icon = String(item.icon || "⚡").trim().slice(0, 4) || "⚡";
    const color = /^#[0-9a-fA-F]{6}$/.test(String(item.color || "")) ? item.color : "#6d6af8";

    if (!Array.isArray(this.data.quickDeck)) this.data.quickDeck = [];
    const existingIdx = item.id ? this.data.quickDeck.findIndex((d) => d.id === item.id) : -1;
    if (existingIdx === -1 && this.data.quickDeck.length >= 12) {
      throw new Error("Limite de 12 raccourcis atteinte dans le Stream Deck.");
    }

    const record = {
      id: item.id && existingIdx !== -1 ? item.id : `deck-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      icon,
      color,
      kind,
      payload: item.payload && typeof item.payload === "object" ? item.payload : {},
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx !== -1) {
      this.data.quickDeck[existingIdx] = record;
    } else {
      this.data.quickDeck.push(record);
    }

    this._save();
    this.emit("quickDeck", this.getQuickDeck());
    return this.getQuickDeck();
  }

  removeQuickDeckItem(id) {
    if (!Array.isArray(this.data.quickDeck)) return [];
    this.data.quickDeck = this.data.quickDeck.filter((d) => d.id !== id);
    this._save();
    this.emit("quickDeck", this.getQuickDeck());
    return this.getQuickDeck();
  }

  // --- 💾 Sauvegarde / Export & Import (.json, SANS aucun secret/mot de passe/cookie) ---

  exportBackup() {
    return {
      schema: "discord-iptv-streamer-backup-v1",
      exportedAt: new Date().toISOString(),
      data: {
        settings: this.getSettings(),
        favorites: this.getFavorites(),
        mediaFavorites: {
          twitch: this.getMediaFavorites("twitch"),
          youtube: this.getMediaFavorites("youtube"),
          kick: this.getMediaFavorites("kick"),
        },
        savedPlaylists: this.getSavedPlaylists().map((pl) => ({
          ...pl,
          items: Array.isArray(pl.items)
            ? pl.items.map((it) => ({
                ...it,
                url: it?.url && !hasEmbeddedCredentials(it.url) ? it.url : "",
              }))
            : [],
        })),
        quickDeck: this.getQuickDeck().map((d) => ({
          ...d,
          payload:
            d?.payload && typeof d.payload === "object"
              ? {
                  ...d.payload,
                  url: d.payload.url && !hasEmbeddedCredentials(d.payload.url) ? d.payload.url : d.payload.url ? "" : undefined,
                }
              : d?.payload,
        })),
        schedules: this.getSchedules(),
        accessList: this.getAccessList(),
        localFolders: this.getLocalFolders(),
        history: this.getHistory(),
        resumePositions: this.getAllResumePositions(),
        stats: this.data.stats,
      },
    };
  }

  importBackup(rawPayload) {
    if (!rawPayload || typeof rawPayload !== "object") {
      throw new Error("Fichier de sauvegarde JSON invalide.");
    }
    const payload = rawPayload.data && typeof rawPayload.data === "object" ? rawPayload.data : rawPayload;
    const restored = [];

    if (payload.settings && typeof payload.settings === "object") {
      // Allowlist stricte : interdit de modifier lanAccessEnabled / watchPartyEnabled par import JSON
      const safeSettings = {};
      for (const [k, v] of Object.entries(payload.settings)) {
        if (ALLOWED_SETTINGS_KEYS.has(k) && !BACKUP_FORBIDDEN_SETTINGS.has(k)) {
          safeSettings[k] = v;
        }
      }
      if (Object.keys(safeSettings).length > 0) {
        this.updateSettings(safeSettings);
        restored.push("Paramètres");
      }
    }
    if (Array.isArray(payload.favorites)) {
      this.data.favorites = [...new Set(payload.favorites.filter((x) => typeof x === "string"))].slice(0, 500);
      restored.push(`Favoris IPTV (${this.data.favorites.length})`);
    }
    if (payload.mediaFavorites && typeof payload.mediaFavorites === "object") {
      for (const k of ["twitch", "youtube", "kick"]) {
        if (Array.isArray(payload.mediaFavorites[k])) {
          this.data.mediaFavorites[k] = payload.mediaFavorites[k].slice(0, 100);
        }
      }
      restored.push("Favoris Twitch/YT/Kick");
    }
    if (Array.isArray(payload.savedPlaylists)) {
      this.data.savedPlaylists = payload.savedPlaylists.slice(0, 30);
      restored.push(`Playlists (${this.data.savedPlaylists.length})`);
    }
    if (Array.isArray(payload.quickDeck)) {
      this.data.quickDeck = payload.quickDeck.slice(0, 12);
      restored.push(`Stream Deck (${this.data.quickDeck.length})`);
    }
    if (Array.isArray(payload.schedules)) {
      this.data.schedules = payload.schedules.slice(0, MAX_SCHEDULES);
      restored.push(`Programmations (${this.data.schedules.length})`);
    }
    if (Array.isArray(payload.accessList)) {
      this.data.accessList = payload.accessList
        .filter((u) => u && typeof u.id === "string" && /^\d{17,20}$/.test(u.id))
        .slice(0, 100);
      restored.push(`Accès Discord (${this.data.accessList.length})`);
    }
    if (Array.isArray(payload.localFolders)) {
      this.data.localFolders = payload.localFolders
        .filter((x) => typeof x === "string" && x.trim() && !isBlockedLocalFolderPath(x))
        .slice(0, 20);
      restored.push(`Dossiers locaux (${this.data.localFolders.length})`);
    }
    if (Array.isArray(payload.history)) {
      this.data.history = payload.history.slice(0, MAX_HISTORY_ENTRIES);
    }
    if (payload.resumePositions && typeof payload.resumePositions === "object") {
      this.data.resumePositions = payload.resumePositions;
    }
    if (payload.stats && typeof payload.stats === "object") {
      this.data.stats = {
        sinceIso: payload.stats.sinceIso || new Date().toISOString(),
        totalPlays: Number(payload.stats.totalPlays) || 0,
        totalSeconds: Number(payload.stats.totalSeconds) || 0,
        byPlatform: payload.stats.byPlatform || {},
        topItems: payload.stats.topItems || {},
        dailySec: payload.stats.dailySec || {},
      };
      restored.push("Statistiques");
    }

    if (restored.length === 0) {
      throw new Error("Aucune donnée compatible trouvée dans ce fichier de sauvegarde.");
    }

    this._save();
    this.emit("favorites", this.getFavorites());
    this.emit("playlists", this.getSavedPlaylists());
    this.emit("schedules", this.getSchedules());
    this.emit("access", this.getAccessList());
    this.emit("history", this.getHistory());
    return { restored };
  }
}

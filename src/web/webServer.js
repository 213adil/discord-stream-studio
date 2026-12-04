import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateQrCodeSvg } from "../utils/qrCodeSvg.js";
import {
  createLogger,
  subscribeLogs,
  sanitizeSecrets,
} from "../utils/logger.js";
import {
  findOwnerVoiceChannel,
  listAllVoiceChannels,
  resolveVoiceTarget,
  checkVoicePermissions,
  formatMemoryUsage,
} from "../utils/voiceHelper.js";
import { handlePublicAuthRoutes, handleProtectedAuthRoutes } from "./routes/authRoutes.js";
import { handleIptvRoutes } from "./routes/iptvRoutes.js";
import { handleMediaRoutes } from "./routes/mediaRoutes.js";
import { handleLocalDebridRoutes } from "./routes/localDebridRoutes.js";
import { handlePlaybackRoutes } from "./routes/playbackRoutes.js";
import { handleSystemRoutes } from "./routes/systemRoutes.js";

const PROTECTED_ROUTERS = [
  handleProtectedAuthRoutes,
  handleIptvRoutes,
  handleMediaRoutes,
  handleLocalDebridRoutes,
  handlePlaybackRoutes,
  handleSystemRoutes,
];

const logger = createLogger("WebPanel");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: http: data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Serveur HTTP natif (zéro dépendance externe) + SSE (Server-Sent Events)
 * pour contrôler le bot IPTV depuis http://localhost:3000.
 */
export class WebPanelServer {
  /**
   * @param {{ client: any, config: any, iptvService: import("../services/iptvService.js").IptvService, streamManager: import("../services/streamManager.js").StreamManager, stateStore: import("../services/stateStore.js").StateStore, automationService?: import("../services/automationService.js").AutomationService, authService?: import("../services/authService.js").AuthService }} deps
   */
  constructor({
    client,
    config,
    iptvService,
    streamManager,
    stateStore,
    automationService = null,
    authService = null,
    mediaProviders = null,
    debridService = null,
    localLibrary = null,
    recorderService = null,
  }) {
    this.client = client;
    this.config = config;
    this.iptvService = iptvService;
    this.streamManager = streamManager;
    this.stateStore = stateStore;
    this.automationService = automationService;
    this.authService = authService;
    this.mediaProviders = mediaProviders;
    this.debridService = debridService;
    this.localLibrary = localLibrary;
    this.recorderService = recorderService;

    this.server = null;
    this._boundHost = config.web?.host || "127.0.0.1";
    this._closing = false;
    /** @type {Set<http.ServerResponse>} */
    this.sseClients = new Set();
    this._unsubLog = null;
    this._onStatusBound = (status) => this._broadcast("status", this._enrichStatus(status));
    this._onQueueBound = (queue) => this._broadcast("queue", queue);
    this._onTelemetryBound = (sample) => this._broadcast("telemetry", sample);
    this._onEventBound = (evt) => this._broadcast("event", evt);
    this._onFavoritesBound = (favs) => this._broadcast("favorites", favs);
    this._onHistoryBound = (hist) => this._broadcast("history", hist);
    this._onAccessBound = (list) => this._broadcast("access", list);
    this._onSettingsBound = (settings) => this._broadcast("settings", settings);
    this._onPlaylistsBound = (playlists) => this._broadcast("playlists", playlists);
    this._onQuickDeckBound = (deck) => this._broadcast("quickDeck", deck);
    this._onRecorderBound = (rec) => this._broadcast("recorder", rec);
    this._onAutomationBound = (snap) => this._broadcast("automation", snap);
  }

  async start() {
    if (!this.config.web?.enabled) return;
    this._closing = false;

    this.streamManager.events.on("status", this._onStatusBound);
    this.streamManager.events.on("queue", this._onQueueBound);
    this.streamManager.events.on("telemetry", this._onTelemetryBound);
    this.stateStore.on("event", this._onEventBound);
    this.stateStore.on("favorites", this._onFavoritesBound);
    this.stateStore.on("history", this._onHistoryBound);
    this.stateStore.on("access", this._onAccessBound);
    this.stateStore.on("settings", this._onSettingsBound);
    this.stateStore.on("playlists", this._onPlaylistsBound);
    this.stateStore.on("quickDeck", this._onQuickDeckBound);
    this.recorderService?.on("change", this._onRecorderBound);
    this.automationService?.on("change", this._onAutomationBound);
    this._unsubLog = subscribeLogs((entry) => this._broadcast("log", entry));

    const lanEnabled = Boolean(this.stateStore?.getSettings()?.lanAccessEnabled) || this.config.web.host === "0.0.0.0";
    const bindHost = lanEnabled ? "0.0.0.0" : this.config.web.host;
    await this._listenOnHost(bindHost);
  }

  async _listenOnHost(bindHost) {
    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        const statusCode =
          Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
        if (statusCode >= 500) {
          logger.error(`Erreur HTTP ${req.method} ${req.url} : ${sanitizeSecrets(err?.message || err)}`);
        }
        if (!res.headersSent) {
          this._sendJson(res, statusCode, { error: sanitizeSecrets(err?.message || "Erreur interne") });
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.config.web.port, bindHost, () => {
        this.server.off("error", reject);
        this._boundHost = bindHost;
        const info = this.getNetworkAccessInfo();
        logger.info(
          bindHost === "0.0.0.0"
            ? `Panel web actif sur http://127.0.0.1:${this.config.web.port} + Wi-Fi local (${info.primaryUrl})`
            : `Panel web actif sur http://${bindHost}:${this.config.web.port}`
        );
        resolve();
      });
    });
  }

  async _rebindHost(nextHost) {
    if (this._boundHost === nextHost && this.server) return;
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const oldServer = this.server;
      this.server = null;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1200);
        timer.unref?.();
        oldServer.close(() => {
          clearTimeout(timer);
          resolve();
        });
        oldServer.closeIdleConnections?.();
        oldServer.closeAllConnections?.();
      });
    }
    await this._listenOnHost(nextHost);
  }

  getNetworkAccessInfo() {
    const port = this.server?.address?.()?.port || this.config.web.port;
    const lanEnabled =
      Boolean(this.stateStore?.getSettings()?.lanAccessEnabled) || this._boundHost === "0.0.0.0";
    const ifaces = os.networkInterfaces();
    const candidates = [];

    for (const [name, list] of Object.entries(ifaces)) {
      if (!Array.isArray(list)) continue;
      for (const addr of list) {
        if (addr.family !== "IPv4" || addr.internal) continue;
        const ip = addr.address;
        const isPrivate =
          ip.startsWith("192.168.") ||
          ip.startsWith("10.") ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
        if (!isPrivate) continue;
        const isVirtual = /vethernet|wsl|docker|vmware|virtualbox|hyper-v|loopback|tailscale|zerotier/i.test(name);
        let priority = isVirtual ? 10 : 100;
        if (/wi-?fi|wlan|ethernet/i.test(name) && !isVirtual) priority += 50;
        if (ip.startsWith("192.168.")) priority += 20;
        candidates.push({ name, ip, url: `http://${ip}:${port}`, priority });
      }
    }

    candidates.sort((a, b) => b.priority - a.priority);
    const primaryUrl = candidates[0]?.url || `http://127.0.0.1:${port}`;
    let qrSvg = "";
    try {
      qrSvg = generateQrCodeSvg(primaryUrl, { pixelSize: 184 });
    } catch {
      qrSvg = "";
    }

    return {
      lanEnabled,
      boundHost: this._boundHost,
      port,
      primaryUrl,
      lanUrls: candidates.map(({ name, ip, url }) => ({ name, ip, url })),
      qrSvg,
      authEnabled: Boolean(this.authService?.isEnabled?.()),
      firewallCmd: `New-NetFirewallRule -DisplayName "Discord IPTV Panel" -Direction Inbound -Protocol TCP -LocalPort ${port} -Action Allow`,
    };
  }

  async stop() {
    this._closing = true;
    this.streamManager.events.off("status", this._onStatusBound);
    this.streamManager.events.off("queue", this._onQueueBound);
    this.streamManager.events.off("telemetry", this._onTelemetryBound);
    this.stateStore.off("event", this._onEventBound);
    this.stateStore.off("favorites", this._onFavoritesBound);
    this.stateStore.off("history", this._onHistoryBound);
    this.stateStore.off("access", this._onAccessBound);
    this.stateStore.off("settings", this._onSettingsBound);
    this.stateStore.off("playlists", this._onPlaylistsBound);
    this.stateStore.off("quickDeck", this._onQuickDeckBound);
    this.recorderService?.off("change", this._onRecorderBound);
    this.automationService?.off("change", this._onAutomationBound);
    if (this._unsubLog) {
      this._unsubLog();
      this._unsubLog = null;
    }

    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
  }

  /**
   * Notifie les clients web quand un utilisateur change de salon vocal sur Discord.
   */
  async notifyVoiceUpdate() {
    if (this.sseClients.size === 0) return;
    const voiceSnapshot = await this._getVoiceSnapshot();
    this._broadcast("voice", voiceSnapshot);
  }

  _broadcast(eventName, payload) {
    if (this.sseClients.size === 0) return;
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(data);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  _enrichStatus(status) {
    return {
      ...status,
      memory: formatMemoryUsage(),
    };
  }

  async _getVoiceSnapshot() {
    const ownerVoice = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId);
    const channels = listAllVoiceChannels(this.client);
    return {
      ownerVoice: ownerVoice
        ? {
            guildId: ownerVoice.guild.id,
            guildName: ownerVoice.guild.name,
            channelId: ownerVoice.channel.id,
            channelName: ownerVoice.channel.name,
          }
        : null,
      channels,
    };
  }

  async _getBotProfile() {
    const user = this.client.user;
    const settings = this.stateStore.getSettings();
    let ownerUser = this.client.users?.cache?.get(this.config.discord.ownerId) || null;
    if (!ownerUser && this.client.users?.fetch) {
      ownerUser = await this.client.users.fetch(this.config.discord.ownerId).catch(() => null);
    }

    const avatarUrl =
      typeof user?.displayAvatarURL === "function"
        ? user.displayAvatarURL({ format: "png", size: 128 })
        : null;
    const ownerAvatarUrl =
      typeof ownerUser?.displayAvatarURL === "function"
        ? ownerUser.displayAvatarURL({ format: "png", size: 128 })
        : null;

    return {
      online: Boolean(user),
      id: user?.id || "",
      username: user?.username || "selfbot",
      displayName: settings.botName || user?.globalName || user?.username || "IPTV Bot",
      tag: user?.tag || user?.username || "",
      avatarUrl,
      prefix: settings.prefix || this.config.discord.prefix,
      owner: {
        id: this.config.discord.ownerId,
        username: ownerUser?.username || "Propriétaire",
        displayName: ownerUser?.globalName || ownerUser?.username || "Propriétaire",
        avatarUrl: ownerAvatarUrl,
      },
    };
  }

  async _handleRequest(req, res) {
    if (this._closing) {
      res.writeHead(503, { Connection: "close", "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Serveur en cours d'arrêt" }));
      return;
    }

    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    // Protection CSRF / Cross-Site sur toutes les requêtes API mutantes (même sur localhost sans mot de passe)
    if (pathname.startsWith("/api/") && MUTATING_METHODS.has(method)) {
      if (!this._isAllowedOrigin(req)) {
        return this._sendJson(res, 403, {
          error: "Requête cross-origin refusée (protection CSRF).",
        });
      }
    }

    const ctx = { req, res, urlObj, pathname, method };

    // --- Routes publiques (Manifest PWA, Auth login/logout/me) + barrière /api/* ---
    const publicHandled = await handlePublicAuthRoutes.call(this, ctx);
    if (publicHandled || res.headersSent || res.writableEnded) return;

    // --- Routes API REST & SSE protégées (dispatchées par domaine) ---
    if (pathname.startsWith("/api/")) {
      for (const router of PROTECTED_ROUTERS) {
        const handled = await router.call(this, ctx);
        if (handled || res.headersSent || res.writableEnded) return;
      }
      this._sendJson(res, 404, { error: "Route API introuvable." });
      return;
    }

    // --- Fichiers statiques du panel (HTML / CSS / JS) ---
    return this._serveStatic(pathname, res);
  }

  async _resolvePanelVoiceTarget(guildId, channelId) {
    let voiceTarget = null;
    if (guildId && channelId) {
      voiceTarget = await resolveVoiceTarget(this.client, guildId, channelId);
    } else {
      voiceTarget = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId);
    }

    if (!voiceTarget) {
      return {
        statusCode: 400,
        error:
          "Aucun salon vocal sélectionné ou détecté. Rejoignez un salon vocal sur Discord ou choisissez-en un dans la liste.",
      };
    }

    const permCheck = checkVoicePermissions(voiceTarget.channel, this.client.user);
    if (!permCheck.ok) {
      return {
        statusCode: 403,
        error: `Permissions manquantes dans "${voiceTarget.channel.name}" : ${permCheck.missing.join(", ")}`,
      };
    }

    return { target: voiceTarget };
  }

  _getEffectiveSettings() {
    const saved = this.stateStore.getSettings();
    const st = this.streamManager.getStatus();
    return {
      botName: saved.botName || this.client.user?.globalName || this.client.user?.username || "IPTV Bot",
      prefix: saved.prefix || this.config.discord.prefix,
      resolution: st.baseQuality?.resolution || st.quality.resolution,
      fps: st.baseQuality?.fps || st.quality.fps,
      bitrateVideo: st.baseQuality?.bitrateVideo || st.quality.bitrateVideo,
      audioBitrate: st.audioBitrate,
      x264Preset: st.x264Preset,
      videoCodec: st.codec,
      videoEncoder: st.encoder,
      streamPreview: this.config.stream.streamPreview,
      stopLeavesVoice: this.config.stream.stopLeavesVoice,
      viewerBufferMs: this.config.stream.viewerBufferMs,
      volume: this.streamManager.volumePercent,
      vodAudioLang: saved.vodAudioLang || "fr",
      vodSubtitleLang: saved.vodSubtitleLang || "off",
      autoNextEpisode: saved.autoNextEpisode !== false,
      autoNextYoutube: saved.autoNextYoutube !== false,
      autoMusicRadio: saved.autoMusicRadio !== false,
      musicLyrics: saved.musicLyrics !== false,
      musicAudioOnly: saved.musicAudioOnly !== false,
      autoSportFps: Boolean(saved.autoSportFps),
      autoGamingFps: saved.autoGamingFps !== false,
      pauseIntermissionScreen: saved.pauseIntermissionScreen !== false,
      autoFreezeFallback: saved.autoFreezeFallback !== false,
      uiTheme: saved.uiTheme || "default",
      watchPartyEnabled: Boolean(saved.watchPartyEnabled),
      autoStopEmptyMinutes: Number(saved.autoStopEmptyMinutes || 0),
      discordPresence: saved.discordPresence !== false,
      logoMask: saved.logoMask,
      screenText: saved.screenText,
    };
  }

  _isAllowedOrigin(req) {
    const fetchSite = String(req.headers?.["sec-fetch-site"] || "").toLowerCase().trim();
    if (fetchSite === "cross-site") {
      return false;
    }
    const origin = String(req.headers?.origin || "").trim();
    if (!origin) return true;
    if (origin === "null") return false;
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const requestHost = String(req.headers?.host || "").toLowerCase().trim();
      return Boolean(requestHost) && originHost === requestHost;
    } catch {
      return false;
    }
  }

  _handleSse(req, res) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      }
    }, 20000);

    req.on("close", () => {
      clearInterval(keepAlive);
      this.sseClients.delete(res);
    });
  }

  async _serveStatic(pathname, res) {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    } catch {
      res.writeHead(400, SECURITY_HEADERS);
      res.end("Bad Request");
      return;
    }
    if (decodedPath.includes("\0")) {
      res.writeHead(400, SECURITY_HEADERS);
      res.end("Bad Request");
      return;
    }
    const safePath = decodedPath.startsWith("/") ? decodedPath.slice(1) : decodedPath;
    const resolved = path.resolve(PUBLIC_DIR, safePath);
    const publicPrefix = PUBLIC_DIR.endsWith(path.sep) ? PUBLIC_DIR : `${PUBLIC_DIR}${path.sep}`;
    if (resolved !== PUBLIC_DIR && !resolved.startsWith(publicPrefix)) {
      res.writeHead(403, SECURITY_HEADERS);
      res.end("Forbidden");
      return;
    }

    try {
      const content = await fs.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        Pragma: "no-cache",
      });
      res.end(content);
    } catch {
      // Fallback SPA -> index.html
      if (!path.extname(safePath)) {
        const html = await fs.readFile(path.join(PUBLIC_DIR, "index.html"));
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
        });
        res.end(html);
        return;
      }
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Not Found");
    }
  }

  _sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      ...SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(body);
  }

  _readJsonBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;

      req.on("data", (chunk) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          aborted = true;
          reject(new Error("Corps de requête trop volumineux."));
          req.destroy();
          return;
        }
        chunks.push(buf);
      });
      req.on("end", () => {
        if (aborted) return;
        const data = Buffer.concat(chunks, totalBytes).toString("utf8");
        if (!data.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error("JSON invalide."));
        }
      });
      req.on("error", (err) => {
        if (!aborted) reject(err);
      });
    });
  }
}


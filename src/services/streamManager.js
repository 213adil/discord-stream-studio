import { spawn } from "node:child_process";
import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  Streamer,
  prepareStream,
  demux,
  Encoders,
  Utils,
} from "@dank074/discord-video-stream";
import { createLogger, sanitizeSecrets } from "../utils/logger.js";
import { assertSafeOutboundUrl, hasEmbeddedCredentials } from "../utils/urlSecurity.js";
import { resolveQualityPreset } from "../config/qualityPresets.js";
import { generateSyncedAssFile } from "./mediaProvidersService.js";
import {
  BENIGN_FFMPEG_PATTERNS,
  detectSystemFontFile,
  escapeDrawtext,
  buildOverlayFilters,
  parseHmsToSeconds,
  matchesLanguage,
} from "./stream/ffmpegUtils.js";
import { renderMusicTvCardImage } from "./stream/musicTvCard.js";
import { buildFfmpegArgs } from "./stream/ffmpegArgs.js";
import {
  renderIntermissionCardImage,
  buildIntermissionFfmpegArgs,
  captureLivePreviewJpeg,
  renderPreviewFromKeyframeBuffer,
} from "./stream/intermissionCard.js";
import {
  getReusableGoLiveConn,
  runSmoothGoLiveStream,
  SmoothMediaWritable,
} from "./stream/smoothStreamRunner.js";

export {
  detectSystemFontFile,
  escapeDrawtext,
  buildOverlayFilters,
  renderMusicTvCardImage,
  buildFfmpegArgs,
  renderIntermissionCardImage,
  buildIntermissionFfmpegArgs,
};

const logger = createLogger("StreamManager");

/**
 * Gestionnaire central du streaming Discord Go Live & du cycle de vie FFmpeg.
 */
export class StreamManager {
  /**
   * @param {import("@lng2004/discord.js-selfbot-v13").Client} client
   * @param {import("../config/config.js").config} appConfig
   * @param {{ stateStore?: import("./stateStore.js").StateStore, iptvService?: import("./iptvService.js").IptvService }} [deps]
   */
  constructor(client, appConfig, deps = {}) {
    this.client = client;
    this.config = appConfig;
    this.stateStore = deps.stateStore || null;
    this.iptvService = deps.iptvService || null;
    this.mediaProviders = deps.mediaProviders || null;
    this.debridService = deps.debridService || null;
    this.localLibrary = deps.localLibrary || null;
    this.streamer = new Streamer(client);
    this.events = new EventEmitter();
    this.events.setMaxListeners(50);

    // Hook dès createStream() pour patcher PacingHandler + tampon spectateurs + télémétrie
    const origCreateStream = this.streamer.createStream.bind(this.streamer);
    this.streamer.createStream = async (...args) => {
      const conn = await origCreateStream(...args);
      this._instrumentWebRtcConn(conn);
      return conn;
    };

    const savedSettings = this.stateStore?.getSettings() || {};

    this.baseQuality = { ...appConfig.stream.defaultQuality };
    this.quality = { ...this.baseQuality };
    this.videoCodec = appConfig.stream.videoCodec;
    this.volumePercent = Number.isFinite(savedSettings.volume) ? savedSettings.volume : 100;
    this.vodAudioLang = savedSettings.vodAudioLang || "fr";
    this.vodSubtitleLang = savedSettings.vodSubtitleLang || "off";
    this.autoNextEpisode = savedSettings.autoNextEpisode !== false;
    this.autoNextYoutube = savedSettings.autoNextYoutube !== false;
    this.autoMusicRadio = savedSettings.autoMusicRadio !== false;
    this.musicLyrics = savedSettings.musicLyrics !== false;
    this.musicAudioOnly = savedSettings.musicAudioOnly !== false;
    this.autoSportFps = Boolean(savedSettings.autoSportFps);
    this.autoGamingFps = savedSettings.autoGamingFps !== false;
    this.pauseIntermissionScreen = savedSettings.pauseIntermissionScreen !== false;
    this.autoFreezeFallback = savedSettings.autoFreezeFallback !== false;
    this.loopMode = "off"; // "off" | "one" | "all"
    this._hwDetectCache = null;
    this.logoMask = savedSettings.logoMask || { enabled: false, zones: ["top-right"] };
    this.screenText = savedSettings.screenText || { enabled: false, text: "" };
    this._activeMusicAssPath = null;
    this._activeMusicCardPath = null;
    this._activeIntermissionCardPath = null;
    this._transitionState = null;
    this._keepGoLiveOnNextAbort = false;
    this._lastKeyframeAnnexB = null;
    this._previewCache = { ts: 0, buffer: null, pending: null };

    this.voiceState = {
      guildId: null,
      guildName: null,
      channelId: null,
      channelName: null,
    };

    this.state = {
      status: "idle",
      channel: null,
      startedAt: null,
      ffmpegPid: null,
      autoSportFpsApplied: false,
      sourceFps: 0,
      ffmpegStats: {
        frame: 0,
        fps: 0,
        bitrate: "N/A",
        speed: "N/A",
        time: "00:00:00",
        mediaTimeSec: 0,
        lastWarning: null,
      },
      // Métadonnées VOD (Seek / Pistes Audio & Sous-titres / Pause / Série)
      playback: {
        isVod: false,
        paused: false,
        durationSec: 0,
        seekOffsetSec: 0,
        positionSec: 0,
        audioTracks: [],
        subtitleTracks: [],
        selectedAudioIndex: 0,
        selectedSubtitleIndex: -1,
        seriesContext: null,
      },
      // EPG live en cours (pour les chaînes TV)
      epgNow: null,
      intermissionActive: false,
      intermissionMessage: "",
      freezeRecoveries: 0,
      retryCount: 0,
      lastError: null,
    };

    this._rtcCounters = {
      vSent: 0,
      vDropped: 0,
      vBytes: 0,
      vMaxBytes: 0,
      aSent: 0,
      lastSnapshotAt: Date.now(),
      lastRates: { vFps: 0, aFps: 0, vKbps: 0, vMaxKB: 0, vDropped: 0 },
    };

    this._telemetryHistory = [];
    this._fpsProbeCache = new Map();
    this.queue = [];
    this._fallbackQueue = [];
    this._lastVoiceTarget = null;
    this._activeAbortController = null;
    this._activeFfmpegProcess = null;
    this._activeOutputStream = null;
    this._activePlayPromise = null;
    this._retryTimer = null;
    this._telemetryTimer = null;
    this._stderrBuffer = "";
    this._sessionId = 0;
    this._lockChain = Promise.resolve();
  }

  async verifyFfmpegAvailable() {
    const ffmpegPath = this.config.stream.ffmpegPath;
    return new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, ["-version"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk.toString()));
      proc.on("error", (err) => {
        reject(
          new Error(
            `Impossible d'exécuter FFmpeg ("${ffmpegPath}") : ${err.message}. Installez FFmpeg et ajoutez-le au PATH.`
          )
        );
      });
      proc.on("close", (code) => {
        if (code === 0) {
          resolve((stdout.split(/\r?\n/)[0] || "FFmpeg détecté").trim());
        } else {
          reject(new Error(`FFmpeg a retourné le code ${code} lors de la vérification.`));
        }
      });
    });
  }

  /**
   * Détecte réellement quels encodeurs GPU matériels (NVENC, QSV, AMF, VAAPI) fonctionnent
   * sur cette machine en lançant un mini-encodage de 0.2s par encodeur.
   */
  async detectHardwareEncoders(force = false) {
    if (this._hwDetectCache && !force) return this._hwDetectCache;

    const ffmpegPath = this.config.stream.ffmpegPath;
    const candidates =
      process.platform === "win32"
        ? [
            { id: "nvenc", codec: "h264_nvenc", label: "NVIDIA NVENC (GPU)", extra: ["-preset", "p4", "-tune", "ll", "-bf", "0"] },
            { id: "qsv", codec: "h264_qsv", label: "Intel QuickSync (QSV)", extra: ["-preset", "veryfast", "-bf", "0"] },
            { id: "amf", codec: "h264_amf", label: "AMD AMF (GPU)", extra: ["-usage", "ultralowlatency", "-bf", "0"] },
          ]
        : [
            { id: "nvenc", codec: "h264_nvenc", label: "NVIDIA NVENC (GPU)", extra: ["-preset", "p4", "-tune", "ll", "-bf", "0"] },
            { id: "vaapi", codec: "h264_vaapi", label: "Linux VAAPI (Intel/AMD)", extra: ["-vaapi_device", "/dev/dri/renderD128", "-vf", "format=nv12,hwupload"] },
            { id: "qsv", codec: "h264_qsv", label: "Intel QuickSync (QSV)", extra: ["-preset", "veryfast", "-bf", "0"] },
          ];

    const available = [];
    for (const c of candidates) {
      const ok = await new Promise((resolve) => {
        const pre = c.id === "vaapi" ? ["-vaapi_device", "/dev/dri/renderD128"] : [];
        const post = c.id === "vaapi" ? ["-vf", "format=nv12,hwupload"] : c.extra;
        const args = [
          "-hide_banner", "-loglevel", "error",
          ...pre,
          "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=0.2",
          "-c:v", c.codec, ...post,
          "-f", "null", "-",
        ];
        const proc = spawn(ffmpegPath, args, { stdio: "ignore", windowsHide: true });
        const timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
          resolve(false);
        }, 4000);
        proc.on("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        proc.on("close", (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
      });
      if (ok) {
        available.push({ id: c.id, codec: c.codec, label: c.label });
      }
    }

    const recommended = available[0]?.id || "software";
    this._hwDetectCache = {
      recommended,
      available: [...available, { id: "software", codec: "libx264", label: "CPU (libx264)" }],
    };
    logger.info(
      `Détection GPU : recommandé=${recommended} | disponibles=[${available.map((a) => a.id).join(", ") || "cpu uniquement"}]`
    );
    return this._hwDetectCache;
  }

  /**
   * Sonde rapidement un média (durée + FPS natif + pistes audio & sous-titres) avec `ffmpeg -i`.
   * Fonctionne sur Windows & Linux sans nécessiter ffprobe.
   */
  async probeMedia(url, headers = {}, timeoutMs = 9000) {
    const ffmpegPath = this.config.stream.ffmpegPath;
    const isHttp = /^https?:\/\//i.test(url);
    const args = ["-hide_banner"];
    if (isHttp) {
      args.push("-user_agent", headers["User-Agent"] || this.config.iptv.userAgent);
      args.push("-rw_timeout", String(Math.max(3000, timeoutMs) * 1000));
    }
    args.push("-i", url);

    return new Promise((resolve) => {
      const proc = spawn(ffmpegPath, args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });

      let stderr = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, timeoutMs);

      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      proc.on("error", () => {
        clearTimeout(timer);
        resolve({ durationSec: 0, videoFps: 0, audioTracks: [], subtitleTracks: [] });
      });

      proc.on("close", () => {
        clearTimeout(timer);
        resolve(this._parseProbeOutput(stderr));
      });
    });
  }

  _parseProbeOutput(stderr) {
    let durationSec = 0;
    const durMatch = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(stderr);
    if (durMatch) {
      durationSec = Math.floor(parseHmsToSeconds(durMatch[1]));
    }

    let videoFps = 0;
    const audioTracks = [];
    const subtitleTracks = [];
    const lines = stderr.split(/\r?\n/);

    let currentTrack = null;
    for (const line of lines) {
      const videoMatch = /^\s*Stream #\d+:\d+(?:\[[^\]]+\])?(?:\([^)]+\))?:\s*Video:\s*(.+)$/i.exec(
        line
      );
      if (videoMatch && videoFps === 0) {
        const desc = videoMatch[1];
        const fpsMatch = /(\d+(?:\.\d+)?)\s*fps/i.exec(desc) || /(\d+(?:\.\d+)?)\s*tbr/i.exec(desc);
        if (fpsMatch) {
          const parsed = Number.parseFloat(fpsMatch[1]);
          if (Number.isFinite(parsed) && parsed > 0 && parsed <= 120) {
            videoFps = parsed;
          }
        }
        currentTrack = null;
        continue;
      }

      const streamMatch = /^\s*Stream #\d+:\d+(?:\[[^\]]+\])?(?:\(([^)]+)\))?:\s*(Audio|Subtitle):\s*(.+)$/i.exec(
        line
      );
      if (streamMatch) {
        const lang = (streamMatch[1] || "und").toLowerCase();
        const kind = streamMatch[2].toLowerCase();
        const desc = streamMatch[3].trim();
        const codec = desc.split(/[\s,(]/)[0].toLowerCase();

        if (kind === "audio") {
          const track = {
            index: audioTracks.length,
            lang,
            codec,
            title: "",
            label: `${lang.toUpperCase()} · ${codec.toUpperCase()}`,
          };
          audioTracks.push(track);
          currentTrack = track;
        } else if (kind === "subtitle") {
          const isBitmap = /(pgs|dvd_subtitle|dvb_subtitle|xsub|vobsub)/i.test(codec);
          const track = {
            index: subtitleTracks.length,
            lang,
            codec,
            isBitmap,
            title: "",
            label: `${lang.toUpperCase()} · ${codec.toUpperCase()}${isBitmap ? " (image)" : ""}`,
          };
          subtitleTracks.push(track);
          currentTrack = track;
        }
        continue;
      }

      if (currentTrack && /^\s+title\s*:\s*(.+)$/i.test(line)) {
        const t = /^\s+title\s*:\s*(.+)$/i.exec(line)[1].trim();
        currentTrack.title = t;
        currentTrack.label = `${currentTrack.lang.toUpperCase()} · ${t} (${currentTrack.codec.toUpperCase()})`;
      } else if (/^\s*Stream #/.test(line)) {
        currentTrack = null;
      }
    }

    return { durationSec, videoFps, audioTracks, subtitleTracks };
  }

  _withLock(fn) {
    const run = this._lockChain.then(fn, fn);
    this._lockChain = run.catch(() => {});
    return run;
  }

  /**
   * Rejoint le salon vocal cible et lance une chaîne live, un film VOD, un épisode ou une URL libre.
   * Supporte l'auto-fallback (`fallbackCandidates`), la reprise VOD (`startAtSec`),
   * le contexte de série (`seriesContext`) et l'Auto-50 FPS Sport.
   */
  async startChannel(voiceTarget, iptvChannel, options = {}) {
    return this._withLock(async () => {
      await this._startChannelUnlocked(voiceTarget, iptvChannel, options);
    });
  }

  /**
   * Lance une URL libre (HTTP/HTTPS/RTMP/RTSP) ou un fichier vidéo local existant.
   */
  async startCustomUrl(voiceTarget, { url, title = "", startAtSec = 0 } = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl || /[\0\r\n]/.test(cleanUrl)) {
      throw new Error("URL ou chemin de fichier requis.");
    }
    const isNetwork = /^(https?|rtmps?|rtsp):\/\//i.test(cleanUrl);
    let finalTarget = cleanUrl;
    if (isNetwork) {
      await assertSafeOutboundUrl(cleanUrl, {
        allowPrivateLan: true,
        allowedProtocols: ["http:", "https:", "rtmp:", "rtmps:", "rtsp:"],
      });
    } else {
      const resolvedPath = path.resolve(cleanUrl);
      const ext = path.extname(resolvedPath).toLowerCase();
      const allowedMediaExts = new Set([
        ".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v", ".ts", ".flv", ".wmv",
        ".mp3", ".flac", ".ogg", ".opus", ".wav", ".m4a", ".aac", ".m3u8",
      ]);
      const lowerPath = resolvedPath.toLowerCase();
      const isSensitivePath =
        lowerPath.startsWith("c:\\windows\\") ||
        lowerPath.startsWith("/etc/") ||
        lowerPath.startsWith("/proc/") ||
        path.basename(lowerPath) === ".env";

      if (isSensitivePath || !allowedMediaExts.has(ext) || !fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        throw new Error(
          "URL invalide (utilisez http://, https:// ou un fichier média local autorisé : mp4, mkv, webm, mp3…)."
        );
      }
      finalTarget = resolvedPath;
    }

    const derivedName =
      String(title || "").trim() ||
      finalTarget.split(/[\\/]/).pop()?.split("?")[0] ||
      "Flux personnalisé";

    const item = {
      id: `url-${Buffer.from(finalTarget).toString("base64url").slice(0, 20)}`,
      type: "custom",
      name: derivedName.slice(0, 100),
      group: isNetwork ? "URL directe" : "Fichier local",
      logo: "",
      url: finalTarget,
      headers: {},
    };

    return this.startChannel(voiceTarget, item, { startAtSec });
  }

  async _startChannelUnlocked(voiceTarget, iptvChannel, options = {}) {
    this._clearRetryTimer();
    const targetGuildId = voiceTarget.guild.id;
    const targetChannelId = voiceTarget.channel.id;
    this._lastVoiceTarget = voiceTarget;

    // Sauvegarde la position VOD précédente avant de changer de média
    this._persistCurrentVodProgress();

    const mustJoinVoice =
      this.voiceState.guildId !== targetGuildId ||
      this.voiceState.channelId !== targetChannelId;
    const targetIsAudioOnly = this._isChannelAudioOnly(iptvChannel);
    const wasAudioOnly = Boolean(this.state.audioOnly);
    const hadGoLive = Boolean(this.streamer?.voiceConnection?.streamConnection);
    const canKeepGoLive = !mustJoinVoice && !targetIsAudioOnly && this._hasReusableGoLive();

    if (this._hasActiveStream() || this.state.status === "paused") {
      logger.info(
        canKeepGoLive
          ? "Changement de flux détecté : maintien du Go Live avec carte de transition..."
          : "Changement de chaîne détecté : arrêt propre du stream en cours..."
      );
      await this._stopStreamInternal({
        keepGoLive: canKeepGoLive,
        silent: canKeepGoLive,
      });

      if (canKeepGoLive) {
        await this._startTransitionCard(iptvChannel, {
          customMessage: `Changement vers ${iptvChannel.group || "le nouveau flux"}…`,
        }).catch((err) => {
          logger.debug(`Carte de transition ignorée : ${err.message}`);
        });
      } else if (hadGoLive && targetIsAudioOnly) {
        // Laisse Discord finaliser STREAM_DELETE avant de basculer sur l'audio vocal
        await this._delay(300);
      } else if (wasAudioOnly && !targetIsAudioOnly && !mustJoinVoice) {
        // Laisse l'état speaking du salon vocal se stabiliser avant d'ouvrir un Go Live
        await this._delay(200);
      }
    }

    if (mustJoinVoice) {
      if (this.voiceState.channelId) {
        logger.info("Changement de salon vocal...");
        this._safeLeaveVoice();
        await this._delay(400);
      }

      logger.info(
        `Connexion au salon vocal "${voiceTarget.channel.name}" sur "${voiceTarget.guild.name}"...`
      );
      await this.streamer.joinVoice(targetGuildId, targetChannelId);

      this.voiceState = {
        guildId: targetGuildId,
        guildName: voiceTarget.guild.name,
        channelId: targetChannelId,
        channelName: voiceTarget.channel.name,
      };
    }

    this._fallbackQueue = Array.isArray(options.fallbackCandidates)
      ? [...options.fallbackCandidates]
      : [];

    // Restaure la qualité de base avant éventuel Auto-50/60 FPS
    this.quality = { ...this.baseQuality };
    this.state.autoSportFpsApplied = false;
    this.state.autoFpsLabel = "";
    this.state.sourceFps = Number(iptvChannel.sourceFps) || 0;

    let isVod =
      iptvChannel.type === "vod" ||
      iptvChannel.type === "episode" ||
      (iptvChannel.type === "music" && !iptvChannel.isLive) ||
      (iptvChannel.type === "youtube" && !iptvChannel.isLive);
    let probed = {
      durationSec: Number(iptvChannel.durationSec) || 0,
      videoFps: Number(iptvChannel.sourceFps) || 0,
      audioTracks: [],
      subtitleTracks: [],
    };
    let selectedAudioIndex = 0;
    let selectedSubtitleIndex = -1;
    let seekOffsetSec = Math.max(0, Math.floor(Number(options.startAtSec) || 0));

    // Auto-60 FPS Gaming sur Twitch, Kick & YouTube (sans délai supplémentaire)
    if (
      (iptvChannel.type === "twitch" || iptvChannel.type === "kick" || iptvChannel.type === "youtube") &&
      this.autoGamingFps &&
      this.state.sourceFps >= 55 &&
      this.baseQuality.fps < 60
    ) {
      const gamingPreset = resolveQualityPreset(this.baseQuality.resolution, 60);
      if (gamingPreset) {
        this.quality = { ...gamingPreset };
        this.state.autoSportFpsApplied = true;
        this.state.autoFpsLabel = "Auto 60 FPS";
        logger.info(
          `Auto-60 FPS Gaming activé pour "${iptvChannel.name}" (source ${this.state.sourceFps} fps → ${gamingPreset.resolution} @ 60 FPS).`
        );
      }
    }

    // Pour une URL libre / fichier local, on sonde pour détecter si c'est un VOD ou un Live
    if (iptvChannel.type === "custom") {
      logger.info(`Analyse du flux personnalisé "${iptvChannel.name}"...`);
      probed = await this.probeMedia(iptvChannel.url, iptvChannel.headers || {}, 7000);
      const hasVodExt = /\.(mp4|mkv|webm|mov|avi|m4v|flv)(\?.*)?$/i.test(iptvChannel.url);
      isVod = probed.durationSec > 10 || hasVodExt;
      this.state.sourceFps = probed.videoFps || 0;
    } else if (iptvChannel.type === "vod" || iptvChannel.type === "episode") {
      logger.info(`Analyse des pistes & durée VOD pour "${iptvChannel.name}"...`);
      probed = await this.probeMedia(iptvChannel.url, iptvChannel.headers || {}, 9000);
      this.state.sourceFps = probed.videoFps || 0;
    } else if (iptvChannel.type === "live" && this.autoSportFps && this.baseQuality.fps < 50) {
      // Auto-50 FPS Sport sur flux Live (sonde rapide 3.5s avec cache 10 min)
      const cacheKey = `${iptvChannel.id || iptvChannel.url}`;
      const cached = this._fpsProbeCache.get(cacheKey);
      let detectedFps = 0;
      if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
        detectedFps = cached.fps;
      } else {
        const liveProbe = await this.probeMedia(iptvChannel.url, iptvChannel.headers || {}, 3500);
        detectedFps = liveProbe.videoFps || 0;
        if (detectedFps > 0) {
          this._fpsProbeCache.set(cacheKey, { fps: detectedFps, ts: Date.now() });
        }
      }
      this.state.sourceFps = detectedFps;
      if (detectedFps >= 48) {
        const sportPreset = resolveQualityPreset(this.baseQuality.resolution, 50);
        if (sportPreset) {
          this.quality = { ...sportPreset };
          this.state.autoSportFpsApplied = true;
          logger.info(
            `Auto-50 FPS Sport activé pour "${iptvChannel.name}" (source détectée à ${detectedFps} fps → ${sportPreset.resolution} @ 50 FPS).`
          );
        }
      }
    }

    if (isVod) {
      // Sélection automatique de la langue audio préférée (ex: fr)
      if (probed.audioTracks.length > 0 && this.vodAudioLang && this.vodAudioLang !== "auto") {
        const match = probed.audioTracks.find((t) =>
          matchesLanguage(t.lang, t.title, this.vodAudioLang)
        );
        if (match) selectedAudioIndex = match.index;
      }

      // Sélection automatique des sous-titres bitmap si configuré
      if (probed.subtitleTracks.length > 0 && this.vodSubtitleLang && this.vodSubtitleLang !== "off") {
        const match = probed.subtitleTracks.find(
          (t) => t.isBitmap && matchesLanguage(t.lang, t.title, this.vodSubtitleLang)
        );
        if (match) selectedSubtitleIndex = match.index;
      }

      // Reprise automatique si aucune position explicite fournie
      if (seekOffsetSec === 0 && options.autoResume !== false && this.stateStore) {
        const mediaKey = this._getMediaKey(iptvChannel);
        const saved = this.stateStore.getResumePosition(mediaKey);
        if (saved && saved.positionSec >= 15) {
          seekOffsetSec = saved.positionSec;
          logger.info(`Reprise VOD automatique à ${seekOffsetSec}s pour "${iptvChannel.name}".`);
        }
      }
    }

    this.state.playback = {
      isVod,
      paused: false,
      durationSec: probed.durationSec,
      seekOffsetSec,
      positionSec: seekOffsetSec,
      audioTracks: probed.audioTracks,
      subtitleTracks: probed.subtitleTracks,
      selectedAudioIndex,
      selectedSubtitleIndex,
      seriesContext: options.seriesContext || null,
    };
    this.state.epgNow = null;
    this.state.retryCount = 0;
    this.state.lastError = null;

    await this._launchStreamPipeline(iptvChannel);

    // Enregistre dans l'historique « Continuer la lecture / Récents »
    this.stateStore?.recordHistory({
      key: this._getMediaKey(iptvChannel),
      type: iptvChannel.type || "live",
      id: iptvChannel.id,
      name: iptvChannel.name,
      group: iptvChannel.group || "",
      logo: iptvChannel.logo || "",
      url: iptvChannel.url || "",
      isVod,
      positionSec: seekOffsetSec,
      durationSec: probed.durationSec,
      seriesContext: options.seriesContext || null,
    });
    this.stateStore?.recordPlaybackStart(iptvChannel);

    // Charge l'EPG en direct en tâche de fond pour les chaînes Live
    if (!isVod && iptvChannel.type === "live" && this.iptvService && iptvChannel.id) {
      const sid = this._sessionId;
      this.iptvService
        .getShortEpg(iptvChannel.id, 3)
        .then((epg) => {
          if (sid !== this._sessionId) return;
          this.state.epgNow = epg?.now || null;
          this._emitStatus();
        })
        .catch(() => {});
    }
  }

  /**
   * Met un flux en pause (VOD ou Entracte manuel) :
   * Si `pauseIntermissionScreen` est activé sur un flux vidéo, garde le Go Live Discord ouvert
   * avec une carte PNG « Pause · Entracte » ultra-légère (5 FPS) au lieu de couper le partage.
   */
  async pause({ customMessage = "" } = {}) {
    return this._withLock(async () => {
      if (!this._hasActiveStream() || !this.state.channel) {
        throw new Error("Aucun flux actif à mettre en pause.");
      }

      const isVod = Boolean(this.state.playback.isVod);
      if (!isVod && !this.pauseIntermissionScreen) {
        throw new Error("Active l'écran d'entracte pour mettre en pause une chaîne en direct.");
      }

      const savedChannel = this.state.channel;
      const wasAudioOnly = Boolean(this.state.audioOnly);
      const savedPlayback = {
        ...this.state.playback,
        paused: true,
        seekOffsetSec: isVod
          ? this._clampVodSeekSec(this.state.playback.positionSec, this.state.playback.durationSec)
          : 0,
      };
      const willShowIntermission = Boolean(
        this.pauseIntermissionScreen && !wasAudioOnly && this.voiceState.channelId
      );
      const keepGoLive = willShowIntermission && this._hasReusableGoLive();

      if (isVod) this._persistCurrentVodProgress();
      this._clearRetryTimer();
      await this._stopStreamInternal({
        keepPlayback: true,
        keepGoLive,
        silent: true,
      });

      this.state.status = "paused";
      this.state.channel = savedChannel;
      this.state.audioOnly = wasAudioOnly;
      this.state.playback = savedPlayback;
      this.state.intermissionActive = false;
      this.state.intermissionMessage = String(customMessage || "").trim().slice(0, 88);

      if (willShowIntermission) {
        try {
          await this._launchIntermissionPipeline(savedChannel, savedPlayback, this.state.intermissionMessage);
        } catch (err) {
          logger.warn(`Carte d'entracte indisponible (pause classique utilisée) : ${err.message}`);
          if (keepGoLive) {
            try {
              this.streamer.stopStream();
            } catch {
              // ignore
            }
          }
        }
      }

      logger.info(
        `Lecture mise en pause${isVod ? ` à ${savedPlayback.positionSec}s` : " (Entracte)"} : "${savedChannel.name}".`
      );
      this._emitStatus();
      return { status: this.getStatus() };
    });
  }

  /**
   * Reprend un film VOD / épisode ou un live mis en pause / entracte sans couper le Go Live.
   */
  async resume() {
    return this._withLock(async () => {
      if (this.state.status !== "paused" || !this.state.channel) {
        throw new Error("Aucune lecture n'est actuellement en pause.");
      }
      const currentChannel = this.state.channel;
      const targetIsAudioOnly = this._isChannelAudioOnly(currentChannel);
      const savedPlayback = {
        ...this.state.playback,
        paused: false,
        seekOffsetSec: this.state.playback.isVod
          ? this._clampVodSeekSec(this.state.playback.positionSec, this.state.playback.durationSec)
          : 0,
      };
      const canKeepGoLive = !targetIsAudioOnly && this._hasReusableGoLive();

      // Stoppe l'éventuel pipeline d'entracte en conservant le Go Live ouvert
      if (this.state.intermissionActive || this._activeFfmpegProcess) {
        await this._stopStreamInternal({
          keepPlayback: true,
          keepGoLive: canKeepGoLive,
          silent: true,
        });
      }

      if (!this.voiceState.channelId && this._lastVoiceTarget) {
        await this.streamer.joinVoice(this._lastVoiceTarget.guild.id, this._lastVoiceTarget.channel.id);
        this.voiceState = {
          guildId: this._lastVoiceTarget.guild.id,
          guildName: this._lastVoiceTarget.guild.name,
          channelId: this._lastVoiceTarget.channel.id,
          channelName: this._lastVoiceTarget.channel.name,
        };
      }

      if (canKeepGoLive) {
        await this._startTransitionCard(currentChannel, {
          customMessage: "Reprise de la lecture en cours…",
        }).catch(() => {});
      }

      this.state.channel = currentChannel;
      this.state.playback = savedPlayback;
      this.state.intermissionActive = false;
      this.state.intermissionMessage = "";
      logger.info(
        `Reprise de la lecture${savedPlayback.isVod ? ` à ${savedPlayback.positionSec}s` : ""} : "${currentChannel.name}".`
      );
      await this._launchStreamPipeline(currentChannel);
      return { status: this.getStatus() };
    });
  }

  /**
   * Diffuse une carte PNG « Pause · Entracte » ultra-légère (5 FPS) pour maintenir le Go Live ouvert.
   */
  async _launchIntermissionPipeline(channel, playback, customMessage = "") {
    const sessionId = ++this._sessionId;
    const abortController = new AbortController();
    this._activeAbortController = abortController;

    if (this._activeIntermissionCardPath) {
      fs.promises.unlink(this._activeIntermissionCardPath).catch(() => {});
      this._activeIntermissionCardPath = null;
    }

    const nextUpTitle =
      this.queue[0]?.name ||
      (playback?.seriesContext?.episodes?.[playback.seriesContext.episodeIndex + 1]?.title
        ? `${playback.seriesContext.seriesName || "Série"} — ${playback.seriesContext.episodes[playback.seriesContext.episodeIndex + 1].title}`
        : "");

    const cardPath = await renderIntermissionCardImage(this.config.stream.ffmpegPath, {
      mode: "pause",
      title: channel?.name || "Lecture en pause",
      subtitle: channel?.group || "",
      nextUpTitle,
      positionSec: playback?.isVod ? playback.positionSec : 0,
      durationSec: playback?.isVod ? playback.durationSec : 0,
      customMessage,
      width: this.quality.width,
      height: this.quality.height,
    });
    if (sessionId !== this._sessionId) {
      fs.promises.unlink(cardPath).catch(() => {});
      return;
    }
    this._activeIntermissionCardPath = cardPath;

    const args = buildIntermissionFfmpegArgs(cardPath, this.quality, {
      ...this.config.stream,
      videoCodec: this.videoCodec,
    });
    const proc = spawn(this.config.stream.ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    // Draine stderr pour éviter tout blocage du buffer de pipe Windows pendant un long entracte
    proc.stderr?.resume();
    proc.on("error", (err) => {
      logger.debug(`Erreur FFmpeg Entracte : ${err.message}`);
    });
    this._activeFfmpegProcess = proc;
    this.state.ffmpegPid = proc.pid ?? null;
    this._activeOutputStream = proc.stdout;
    this.state.intermissionActive = true;

    const playPromise = runSmoothGoLiveStream(
      proc.stdout,
      this.streamer,
      {
        width: this.quality.width,
        height: this.quality.height,
        frameRate: 5,
        codecFallback: this.videoCodec,
        isLive: false,
        reuseExistingStream: true,
        shouldKeepStreamOnExit: () => Boolean(this._keepGoLiveOnNextAbort),
        onBeforeAttach: () => this._stopTransitionCard({ keepGoLive: true }),
        onWebRtcConn: (conn) => this._instrumentWebRtcConn(conn),
      },
      abortController.signal
    ).catch(() => {
      // Interruption volontaire lors de resume() ou stop()
    });
    this._activePlayPromise = playPromise;
  }

  /**
   * Lance une carte de transition « Changement de flux » (5 FPS) sur le Go Live existant
   * afin que les spectateurs ne soient JAMAIS déconnectés pendant le zapping / chargement / seek.
   */
  async _startTransitionCard(targetChannel, { customMessage = "" } = {}) {
    if (!this._hasReusableGoLive()) return;
    await this._stopTransitionCard({ keepGoLive: true });

    const abortController = new AbortController();
    const cardPath = await renderIntermissionCardImage(this.config.stream.ffmpegPath, {
      mode: "transition",
      title: targetChannel?.name || "Changement de flux…",
      subtitle: targetChannel?.group || "",
      nextUpTitle: this.queue[0]?.name || "",
      customMessage,
      width: this.quality.width,
      height: this.quality.height,
    });

    if (abortController.signal.aborted || !this._hasReusableGoLive()) {
      fs.promises.unlink(cardPath).catch(() => {});
      return;
    }

    const args = buildIntermissionFfmpegArgs(cardPath, this.quality, {
      ...this.config.stream,
      videoCodec: this.videoCodec,
    });
    const proc = spawn(this.config.stream.ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    proc.stderr?.resume();
    proc.on("error", (err) => {
      logger.debug(`Erreur FFmpeg Transition : ${err.message}`);
    });

    const playPromise = runSmoothGoLiveStream(
      proc.stdout,
      this.streamer,
      {
        width: this.quality.width,
        height: this.quality.height,
        frameRate: 5,
        codecFallback: this.videoCodec,
        isLive: false,
        reuseExistingStream: true,
        keepStreamOnExit: true,
        onWebRtcConn: (conn) => this._instrumentWebRtcConn(conn),
      },
      abortController.signal
    ).catch(() => {
      // Interruption normale dès que le nouveau flux est prêt à s'attacher
    });

    this._transitionState = {
      abortController,
      proc,
      outputStream: proc.stdout,
      playPromise,
      cardPath,
    };
  }

  /**
   * Coupe proprement la carte de transition (sans couper le Go Live si keepGoLive=true).
   */
  async _stopTransitionCard({ keepGoLive = true } = {}) {
    const tr = this._transitionState;
    if (!tr) return;
    this._transitionState = null;

    try {
      tr.abortController?.abort();
    } catch {
      // ignore
    }
    try {
      tr.outputStream?.destroy();
    } catch {
      // ignore
    }
    if (tr.proc) {
      await this._terminateProcess(tr.proc);
    }
    if (tr.playPromise) {
      await Promise.race([tr.playPromise.catch(() => {}), this._delay(400)]);
    }
    if (tr.cardPath) {
      fs.promises.unlink(tr.cardPath).catch(() => {});
    }
    if (!keepGoLive) {
      try {
        if (typeof this.streamer.stopStream === "function") {
          this.streamer.stopStream();
        }
      } catch {
        // ignore
      }
    }
  }

  /**
   * Capture un aperçu JPEG (480x270) du flux ou de l'écran actif (cache 3s anti-surcharge).
   */
  async getLivePreviewJpeg({ force = false } = {}) {
    if (!this.state.channel || !["running", "paused", "starting"].includes(this.state.status)) {
      throw new Error("Aucun flux actif pour générer un aperçu.");
    }
    const now = Date.now();
    if (!force && this._previewCache.buffer && now - this._previewCache.ts < 3000) {
      return this._previewCache.buffer;
    }
    if (this._previewCache.pending) {
      return this._previewCache.pending;
    }

    const staticCardPath = this.state.intermissionActive
      ? this._activeIntermissionCardPath
      : this._activeMusicCardPath;

    const task = (async () => {
      if (staticCardPath && fs.existsSync(staticCardPath)) {
        return captureLivePreviewJpeg(this.config.stream.ffmpegPath, this.state.channel, {
          staticCardPath,
        });
      }
      // Priorité absolue : décoder le dernier keyframe H.264 déjà en mémoire (0 connexion IPTV en double !)
      if (this._lastKeyframeAnnexB) {
        return renderPreviewFromKeyframeBuffer(this.config.stream.ffmpegPath, this._lastKeyframeAnnexB);
      }
      // Repli uniquement pour fichiers locaux (jamais de 2e connexion HTTP sur un flux IPTV live !)
      if (!/^https?:\/\//i.test(String(this.state.channel?.url || ""))) {
        return captureLivePreviewJpeg(this.config.stream.ffmpegPath, this.state.channel, {
          iptvConfig: this.config.iptv,
          playbackOpts: {
            isVod: this.state.playback.isVod,
            positionSec: this.state.playback.positionSec,
            logoMask: this.logoMask,
            screenText: this.screenText,
          },
        });
      }
      throw new Error("En attente de la première image clé du flux…");
    })()
      .then((buf) => {
        this._previewCache.ts = Date.now();
        this._previewCache.buffer = buf;
        this._previewCache.pending = null;
        return buf;
      })
      .catch((err) => {
        this._previewCache.pending = null;
        throw err;
      });

    this._previewCache.pending = task;
    return task;
  }

  /**
   * Passe à l'épisode précédent (-1) ou suivant (+1) de la série en cours.
   */
  async playAdjacentEpisode(delta) {
    return this._withLock(async () => {
      const ctx = this.state.playback?.seriesContext;
      if (!ctx || !Array.isArray(ctx.episodes)) {
        throw new Error("Aucune série avec liste d'épisodes active.");
      }
      const nextIdx = (ctx.episodeIndex ?? 0) + delta;
      if (nextIdx < 0 || nextIdx >= ctx.episodes.length) {
        throw new Error(delta > 0 ? "Dernier épisode de la saison atteint." : "Déjà au premier épisode.");
      }
      if (!this._lastVoiceTarget && !this.voiceState.channelId) {
        throw new Error("Aucun salon vocal actif.");
      }

      const nextEp = ctx.episodes[nextIdx];
      const nextCtx = { ...ctx, episodeIndex: nextIdx };
      const playable = {
        id: String(nextEp.id),
        type: "episode",
        name: `${ctx.seriesName ? `${ctx.seriesName} — ` : ""}${nextEp.title}`,
        group: nextEp.group || ctx.seriesName || "Série",
        logo: nextEp.logo || this.state.channel?.logo || "",
        url: nextEp.url,
        headers: {},
      };

      const target = this._lastVoiceTarget || {
        guild: { id: this.voiceState.guildId, name: this.voiceState.guildName },
        channel: { id: this.voiceState.channelId, name: this.voiceState.channelName },
      };

      await this._startChannelUnlocked(target, playable, {
        seriesContext: nextCtx,
        startAtSec: 0,
        autoResume: false,
      });

      return { status: this.getStatus(), episode: playable };
    });
  }

  // --- File d'attente (Playlist / Queue) ---

  getQueue() {
    return this.queue.map((q) => ({ ...q }));
  }

  enqueue(item) {
    if (!item || !item.name) {
      throw new Error("Élément de file d'attente invalide.");
    }
    if (this.queue.length >= 100) {
      throw new Error("La file d'attente est pleine (100 éléments max).");
    }
    const entry = {
      queueId: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: item.type || "live",
      id: String(item.id || ""),
      name: String(item.name),
      group: String(item.group || ""),
      logo: String(item.logo || ""),
      url: item.url ? String(item.url) : "",
      episode: item.episode || null,
      track: item.track || null,
      seriesContext: item.seriesContext || null,
      requestedBy: item.requestedBy || null,
      addedAt: new Date().toISOString(),
    };
    this.queue.push(entry);
    this.events.emit("queue", this.getQueue());
    return { item: entry, queue: this.getQueue() };
  }

  removeFromQueue(queueId) {
    this.queue = this.queue.filter((q) => q.queueId !== queueId);
    this.events.emit("queue", this.getQueue());
    return this.getQueue();
  }

  moveInQueue(queueId, delta) {
    const idx = this.queue.findIndex((q) => q.queueId === queueId);
    if (idx === -1) return this.getQueue();
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= this.queue.length) return this.getQueue();
    const [el] = this.queue.splice(idx, 1);
    this.queue.splice(targetIdx, 0, el);
    this.events.emit("queue", this.getQueue());
    return this.getQueue();
  }

  clearQueue() {
    this.queue = [];
    this.events.emit("queue", []);
    return [];
  }

  shuffleQueue() {
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    this.events.emit("queue", this.getQueue());
    return this.getQueue();
  }

  setLoopMode(mode) {
    const clean = ["off", "one", "all"].includes(mode) ? mode : "off";
    this.loopMode = clean;
    this._emitStatus();
    return this.loopMode;
  }

  /**
   * Lance le prochain élément de la file d'attente (ou l'épisode suivant si file vide).
   */
  async playNext(voiceTargetOverride = null) {
    return this._withLock(async () => {
      const target =
        voiceTargetOverride ||
        this._lastVoiceTarget ||
        (this.voiceState.channelId
          ? {
              guild: { id: this.voiceState.guildId, name: this.voiceState.guildName },
              channel: { id: this.voiceState.channelId, name: this.voiceState.channelName },
            }
          : null);

      if (!target) {
        throw new Error("Aucun salon vocal cible disponible pour lancer le média suivant.");
      }

      if (this.queue.length > 0) {
        const nextItem = this.queue.shift();
        this.events.emit("queue", this.getQueue());
        const playable = await this._resolveQueueItem(nextItem);
        if (!playable) {
          throw new Error(`Élément "${nextItem.name}" introuvable dans le catalogue.`);
        }
        const fallbacks =
          playable.type === "live" && this.iptvService
            ? await this.iptvService.getFallbackCandidates(playable, 3)
            : [];
        await this._startChannelUnlocked(target, playable, {
          fallbackCandidates: fallbacks,
          seriesContext: nextItem.seriesContext || null,
        });
        return { source: "queue", item: playable, status: this.getStatus() };
      }

      // Si file vide, tente l'épisode suivant de la série en cours
      const ctx = this.state.playback?.seriesContext;
      if (ctx && Array.isArray(ctx.episodes) && (ctx.episodeIndex ?? 0) + 1 < ctx.episodes.length) {
        const nextIdx = (ctx.episodeIndex ?? 0) + 1;
        const nextEp = ctx.episodes[nextIdx];
        const playable = {
          id: String(nextEp.id),
          type: "episode",
          name: `${ctx.seriesName ? `${ctx.seriesName} — ` : ""}${nextEp.title}`,
          group: nextEp.group || ctx.seriesName || "Série",
          logo: nextEp.logo || this.state.channel?.logo || "",
          url: nextEp.url,
          headers: {},
        };
        await this._startChannelUnlocked(target, playable, {
          seriesContext: { ...ctx, episodeIndex: nextIdx },
          startAtSec: 0,
          autoResume: false,
        });
        return { source: "series", item: playable, status: this.getStatus() };
      }

      throw new Error("La file d'attente est vide et aucun épisode suivant n'est disponible.");
    });
  }

  async _resolveQueueItem(qItem) {
    if (qItem.type === "twitch" && this.mediaProviders) {
      return await this.mediaProviders.resolveTwitchPlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "youtube" && this.mediaProviders) {
      return await this.mediaProviders.resolveYouTubePlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "music" && this.mediaProviders) {
      return await this.mediaProviders.resolveMusicPlayable(qItem.track || qItem, {
        fetchLyrics: this.musicLyrics,
      });
    }
    if (qItem.type === "radio" && this.mediaProviders) {
      return this.mediaProviders.resolveRadioPlayable(qItem.station || qItem);
    }
    if (qItem.type === "arte" && this.mediaProviders) {
      return await this.mediaProviders.resolveArtePlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "francetv" && this.mediaProviders) {
      return await this.mediaProviders.resolveFranceTvPlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "kick" && this.mediaProviders) {
      return await this.mediaProviders.resolveKickPlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "clip" && this.mediaProviders) {
      return await this.mediaProviders.resolveSocialClipPlayable(qItem.url || qItem.id);
    }
    if (qItem.type === "local" && this.localLibrary) {
      const { playable } = await this.localLibrary.resolveLocalPlayable(qItem.id);
      return playable;
    }
    if (qItem.type === "debrid" && this.debridService) {
      return await this.debridService.resolvePlayableStream({
        torrentId: qItem.torrentId || qItem.id,
        fileId: qItem.fileId || "",
        linkUrl: qItem.url || "",
        title: qItem.name || "",
      });
    }
    if (qItem.type === "episode" && this.iptvService) {
      const sid = qItem.seriesId || qItem.episode?.seriesId || qItem.seriesContext?.seriesId;
      const eid = qItem.episode?.id || qItem.id;
      const resolved = await this.iptvService.resolveSeriesEpisode(sid, eid);
      if (resolved) {
        qItem.seriesContext = resolved.seriesContext;
        return resolved.playable;
      }
      return null;
    }
    if (qItem.type === "custom" && qItem.url) {
      if (/^(https?|rtmps?|rtsp):\/\//i.test(qItem.url)) {
        await assertSafeOutboundUrl(qItem.url, {
          allowPrivateLan: true,
          allowedProtocols: ["http:", "https:", "rtmp:", "rtmps:", "rtsp:"],
        });
      }
      return {
        id: qItem.id || `url-${Date.now()}`,
        type: "custom",
        name: qItem.name,
        group: qItem.group || "URL directe",
        logo: qItem.logo || "",
        url: qItem.url,
        headers: {},
      };
    }
    if (this.iptvService && qItem.id) {
      return await this.iptvService.findItemById(qItem.type || "live", qItem.id);
    }
    return null;
  }

  getTelemetryHistory() {
    return [...this._telemetryHistory];
  }

  /**
   * Avance ou recule dans un film VOD / épisode (en secondes absolues).
   */
  async seek(targetSec) {
    return this._withLock(async () => {
      const activeOrPaused = this._hasActiveStream() || this.state.status === "paused";
      if (!activeOrPaused || !this.state.channel || !this.state.playback.isVod) {
        throw new Error("Le seek est disponible uniquement pendant la lecture d'un film ou d'un épisode.");
      }

      const maxSec =
        this.state.playback.durationSec > 10 ? this.state.playback.durationSec - 5 : Number.MAX_SAFE_INTEGER;
      const clamped = Math.max(0, Math.min(maxSec, Math.floor(Number(targetSec) || 0)));

      if (this.state.status === "paused") {
        this.state.playback.seekOffsetSec = clamped;
        this.state.playback.positionSec = clamped;
        this._persistCurrentVodProgress();
        this._emitStatus();
        return { positionSec: clamped, status: this.getStatus() };
      }

      const currentChannel = this.state.channel;
      const savedPlayback = {
        ...this.state.playback,
        paused: false,
        seekOffsetSec: clamped,
        positionSec: clamped,
      };

      await this._restartCurrentStreamWithTransition(currentChannel, savedPlayback, {
        transitionMessage: "Déplacement dans la lecture…",
      });

      return { positionSec: clamped, status: this.getStatus() };
    });
  }

  /**
   * Change la piste audio ou sous-titres d'un VOD en cours (relance proprement à la position courante).
   */
  async setTracks({ audioIndex, subtitleIndex }) {
    return this._withLock(async () => {
      if (!this._hasActiveStream() || !this.state.channel || !this.state.playback.isVod) {
        throw new Error("Aucun film ou épisode en cours de lecture.");
      }

      const currentPos = this._clampVodSeekSec(
        this.state.playback.positionSec,
        this.state.playback.durationSec
      );
      const nextAudio =
        audioIndex !== undefined ? Math.max(0, Number(audioIndex) || 0) : this.state.playback.selectedAudioIndex;
      const nextSub =
        subtitleIndex !== undefined ? Number(subtitleIndex) : this.state.playback.selectedSubtitleIndex;

      const currentChannel = this.state.channel;
      const savedPlayback = {
        ...this.state.playback,
        seekOffsetSec: currentPos,
        positionSec: currentPos,
        selectedAudioIndex: nextAudio,
        selectedSubtitleIndex: nextSub,
      };

      await this._restartCurrentStreamWithTransition(currentChannel, savedPlayback, {
        transitionMessage: "Changement de piste audio / sous-titres…",
      });

      return { status: this.getStatus() };
    });
  }

  /**
   * Modifie le volume audio (0 à 200 %) et relance à la volée à la même position si actif.
   */
  async setVolume(percent) {
    const clean = Math.min(200, Math.max(0, Math.round(Number(percent))));
    if (!Number.isFinite(clean)) {
      throw new Error("Volume invalide (utilisez une valeur entre 0 et 200).");
    }

    return this._withLock(async () => {
      this.volumePercent = clean;
      this.stateStore?.updateSettings({ volume: clean });
      logger.info(`Volume audio réglé sur ${clean}%.`);

      let restarted = false;
      if (this._hasActiveStream() && this.state.status !== "paused" && this.state.channel && this.voiceState.channelId) {
        const currentChannel = this.state.channel;
        const savedPlayback = {
          ...this.state.playback,
          seekOffsetSec: this.state.playback.isVod
            ? this._clampVodSeekSec(this.state.playback.positionSec, this.state.playback.durationSec)
            : 0,
        };
        await this._restartCurrentStreamWithTransition(currentChannel, savedPlayback, {
          transitionMessage: `Volume réglé sur ${clean}%…`,
        });
        restarted = true;
      }

      this._emitStatus();
      return { volume: clean, restarted };
    });
  }

  async stopStream(options = {}) {
    return this._withLock(async () => {
      this._clearRetryTimer();
      this._persistCurrentVodProgress();
      await this._stopStreamInternal();

      const shouldLeave =
        options.leaveVoice !== undefined
          ? options.leaveVoice
          : this.config.stream.stopLeavesVoice;

      if (shouldLeave) {
        this._safeLeaveVoice();
      }
    });
  }

  async leaveVoice() {
    return this._withLock(async () => {
      this._clearRetryTimer();
      this._persistCurrentVodProgress();
      await this._stopStreamInternal();
      this._safeLeaveVoice();
    });
  }

  async setQuality(resolution, fps) {
    const preset = resolveQualityPreset(resolution, fps);
    if (!preset) {
      throw new Error("Paramètres invalides. Utilisez : !qualite <720p|1080p> <25|30|50|60>");
    }

    return this._withLock(async () => {
      this.baseQuality = { ...preset };
      this.quality = { ...preset };
      this.state.autoSportFpsApplied = false;
      logger.info(
        `Qualité mise à jour : ${preset.resolution} @ ${preset.fps} FPS (${preset.bitrateVideo}k)`
      );

      if (this._hasActiveStream() && this.state.status !== "paused" && this.state.channel && this.voiceState.channelId) {
        const currentChannel = this.state.channel;
        const savedPlayback = {
          ...this.state.playback,
          seekOffsetSec: this.state.playback.isVod
            ? this._clampVodSeekSec(this.state.playback.positionSec, this.state.playback.durationSec)
            : 0,
        };
        await this._restartCurrentStreamWithTransition(currentChannel, savedPlayback, {
          transitionMessage: `Qualité : ${preset.resolution} @ ${preset.fps} FPS…`,
        });
        return { quality: { ...this.quality }, restarted: true };
      }

      this._emitStatus();
      return { quality: { ...this.quality }, restarted: false };
    });
  }

  async setCodec(codec) {
    const normalized = String(codec || "").toUpperCase().trim();
    if (!["H264", "VP8"].includes(normalized)) {
      throw new Error("Codec invalide. Utilisez : !codec <H264|VP8>");
    }

    return this._withLock(async () => {
      this.videoCodec = normalized;
      logger.info(`Codec vidéo mis à jour : ${normalized}`);

      if (this._hasActiveStream() && this.state.channel && this.voiceState.channelId) {
        const currentChannel = this.state.channel;
        const savedPlayback = {
          ...this.state.playback,
          seekOffsetSec: this.state.playback.isVod ? this.state.playback.positionSec : 0,
        };
        this._clearRetryTimer();
        await this._stopStreamInternal({ keepPlayback: true });
        this.state.playback = savedPlayback;
        await this._delay(250);
        await this._launchStreamPipeline(currentChannel);
        return { codec: this.videoCodec, restarted: true };
      }

      this._emitStatus();
      return { codec: this.videoCodec, restarted: false };
    });
  }

  /**
   * Met à jour les paramètres de diffusion, préférences VOD et overlays depuis le panel web.
   */
  async applyStreamSettings(opts = {}) {
    return this._withLock(async () => {
      let needsRestart = false;
      let codecChanged = false;
      let musicModeChanged = false;

      if (opts.resolution || opts.fps) {
        const res = String(opts.resolution || this.baseQuality.resolution).toLowerCase().trim();
        const fps = Number(opts.fps || this.baseQuality.fps);
        const preset = resolveQualityPreset(res, fps);
        if (preset) {
          if (preset.resolution !== this.quality.resolution || preset.fps !== this.quality.fps) {
            needsRestart = true;
          }
          this.baseQuality = { ...preset };
          this.quality = { ...preset };
          this.state.autoSportFpsApplied = false;
        }
      }

      if (opts.bitrateVideo !== undefined) {
        const br = Math.min(10000, Math.max(800, Number(opts.bitrateVideo) || this.quality.bitrateVideo));
        if (br !== this.quality.bitrateVideo) needsRestart = true;
        this.baseQuality.bitrateVideo = br;
        this.baseQuality.bitrateVideoMax = Math.round(br * 1.15);
        this.quality.bitrateVideo = br;
        this.quality.bitrateVideoMax = Math.round(br * 1.15);
      }

      if (opts.audioBitrate !== undefined) {
        const abr = Math.min(320, Math.max(64, Number(opts.audioBitrate) || this.config.stream.audioBitrate));
        if (abr !== this.config.stream.audioBitrate) needsRestart = true;
        this.config.stream.audioBitrate = abr;
      }

      if (opts.x264Preset && ["ultrafast", "superfast", "veryfast", "faster", "fast"].includes(opts.x264Preset)) {
        if (opts.x264Preset !== this.config.stream.x264Preset) needsRestart = true;
        this.config.stream.x264Preset = opts.x264Preset;
      }

      if (opts.videoCodec && ["H264", "VP8"].includes(String(opts.videoCodec).toUpperCase())) {
        const c = String(opts.videoCodec).toUpperCase();
        if (c !== this.videoCodec) {
          needsRestart = true;
          codecChanged = true;
        }
        this.videoCodec = c;
      }

      if (opts.videoEncoder && ["software", "nvenc", "vaapi", "qsv", "amf"].includes(opts.videoEncoder)) {
        if (opts.videoEncoder !== this.config.stream.videoEncoder) needsRestart = true;
        this.config.stream.videoEncoder = opts.videoEncoder;
      }

      if (typeof opts.streamPreview === "boolean") {
        if (opts.streamPreview !== this.config.stream.streamPreview) needsRestart = true;
        this.config.stream.streamPreview = opts.streamPreview;
      }

      if (typeof opts.stopLeavesVoice === "boolean") {
        this.config.stream.stopLeavesVoice = opts.stopLeavesVoice;
      }

      if (opts.viewerBufferMs !== undefined) {
        const bufMs = Math.min(1000, Math.max(0, Number(opts.viewerBufferMs) || 0));
        this.config.stream.viewerBufferMs = bufMs;
        const rtcConn = this.streamer?.voiceConnection?.streamConnection?.webRtcConn;
        const minUnits = Math.round(bufMs / 10);
        const maxUnits = Math.max(30, minUnits + 25);
        for (const rtpCfg of [rtcConn?._videoPacketizer?.rtpConfig, rtcConn?._audioPacketizer?.rtpConfig]) {
          if (rtpCfg) {
            rtpCfg.playoutDelayMin = minUnits;
            rtpCfg.playoutDelayMax = maxUnits;
          }
        }
      }

      if (opts.volume !== undefined) {
        const vol = Math.min(200, Math.max(0, Math.round(Number(opts.volume))));
        if (Number.isFinite(vol) && vol !== this.volumePercent) {
          this.volumePercent = vol;
          needsRestart = true;
        }
      }

      if (typeof opts.vodAudioLang === "string") {
        this.vodAudioLang = opts.vodAudioLang.toLowerCase().trim() || "fr";
      }

      if (typeof opts.vodSubtitleLang === "string") {
        this.vodSubtitleLang = opts.vodSubtitleLang.toLowerCase().trim() || "off";
      }

      if (typeof opts.autoNextEpisode === "boolean") {
        this.autoNextEpisode = opts.autoNextEpisode;
      }

      if (typeof opts.autoNextYoutube === "boolean") {
        this.autoNextYoutube = opts.autoNextYoutube;
      }

      if (typeof opts.autoMusicRadio === "boolean") {
        this.autoMusicRadio = opts.autoMusicRadio;
      }

      if (typeof opts.musicLyrics === "boolean") {
        this.musicLyrics = opts.musicLyrics;
      }

      if (typeof opts.musicAudioOnly === "boolean") {
        if (opts.musicAudioOnly !== this.musicAudioOnly) {
          this.musicAudioOnly = opts.musicAudioOnly;
          if (this.state.channel && (this.state.channel.isMusic || this.state.channel.type === "music")) {
            needsRestart = true;
            musicModeChanged = true;
          }
        }
      }

      if (typeof opts.pauseIntermissionScreen === "boolean") {
        this.pauseIntermissionScreen = opts.pauseIntermissionScreen;
      }

      if (typeof opts.autoFreezeFallback === "boolean") {
        this.autoFreezeFallback = opts.autoFreezeFallback;
      }

      if (typeof opts.autoSportFps === "boolean") {
        this.autoSportFps = opts.autoSportFps;
      }

      if (typeof opts.autoGamingFps === "boolean") {
        this.autoGamingFps = opts.autoGamingFps;
      }

      if (opts.logoMask && typeof opts.logoMask === "object") {
        const prev = JSON.stringify(this.logoMask);
        this.logoMask = { ...this.logoMask, ...opts.logoMask };
        if (JSON.stringify(this.logoMask) !== prev) needsRestart = true;
      }

      if (opts.screenText && typeof opts.screenText === "object") {
        const prev = JSON.stringify(this.screenText);
        this.screenText = { ...this.screenText, ...opts.screenText };
        if (JSON.stringify(this.screenText) !== prev) needsRestart = true;
      }

      let restarted = false;
      if (needsRestart && this.state.channel && this.voiceState.channelId) {
        const currentChannel = this.state.channel;
        const targetIsAudioOnly = this._isChannelAudioOnly(currentChannel);

        if (this.state.status === "paused") {
          // En pause sur une musique : ajuste proprement le mode Audio Vocal <-> Écran TV sans relancer la lecture !
          if (musicModeChanged) {
            const savedPlayback = { ...this.state.playback, paused: true };
            const savedMsg = this.state.intermissionMessage || "";
            if (targetIsAudioOnly) {
              // Pause Vidéo (Entracte) -> Pause Audio-Uniquement (ferme le Go Live proprement)
              await this._stopStreamInternal({ keepPlayback: true, keepGoLive: false, silent: true });
              this.state.status = "paused";
              this.state.channel = currentChannel;
              this.state.audioOnly = true;
              this.state.playback = savedPlayback;
              this.state.intermissionActive = false;
              this.state.intermissionMessage = "";
            } else {
              // Pause Audio-Uniquement -> Pause Vidéo (lance l'écran d'entracte si activé)
              this.state.status = "paused";
              this.state.channel = currentChannel;
              this.state.audioOnly = false;
              this.state.playback = savedPlayback;
              this.state.intermissionMessage = savedMsg;
              if (this.pauseIntermissionScreen && this.voiceState.channelId) {
                try {
                  await this._launchIntermissionPipeline(currentChannel, savedPlayback, savedMsg);
                } catch (err) {
                  logger.warn(`Carte d'entracte indisponible : ${err.message}`);
                }
              }
            }
            restarted = true;
          }
        } else if (this._hasActiveStream()) {
          const savedPlayback = {
            ...this.state.playback,
            seekOffsetSec: this.state.playback.isVod
              ? this._clampVodSeekSec(this.state.playback.positionSec, this.state.playback.durationSec)
              : 0,
          };
          await this._restartCurrentStreamWithTransition(currentChannel, savedPlayback, {
            forceRecreateGoLive: codecChanged || musicModeChanged,
            transitionMessage: musicModeChanged
              ? targetIsAudioOnly
                ? "Passage en Audio vocal…"
                : "Passage en Écran TV + Paroles…"
              : "Application des paramètres…",
          });
          restarted = true;
        }
      }

      this._emitStatus();
      return { status: this.getStatus(), restarted };
    });
  }

  _emitStatus() {
    this.events.emit("status", this.getStatus());
  }

  getWebRtcDiagnostics() {
    const voiceConn = this.streamer?.voiceConnection;
    const streamConn = voiceConn?.streamConnection;
    const voiceRtcState = voiceConn?.webRtcConn?.webRtcConn?.state?.() || "disconnected";
    const streamRtcState = streamConn?.webRtcConn?.webRtcConn?.state?.() || "inactive";
    const streamReady = Boolean(streamConn?.webRtcConn?.ready);
    const daveReady = this.state.audioOnly
      ? Boolean(voiceConn?.daveReady)
      : Boolean(streamConn?.daveReady);

    return {
      voiceRtcState,
      streamRtcState,
      streamReady,
      daveReady,
      rates: { ...this._rtcCounters.lastRates },
    };
  }

  _sanitizeChannelForClient(ch) {
    if (!ch || typeof ch !== "object") return null;
    const safeSourceUrl =
      ch.sourceUrl && /^https?:\/\//i.test(ch.sourceUrl) && !hasEmbeddedCredentials(ch.sourceUrl)
        ? ch.sourceUrl
        : ch.provider === "radio" && ch.url && /^https?:\/\//i.test(ch.url) && !hasEmbeddedCredentials(ch.url)
          ? ch.url
          : "";
    const safeMusicMeta = ch.musicMeta
      ? {
          provider: ch.musicMeta.provider || "",
          providerLabel: ch.musicMeta.providerLabel || "",
          title: ch.musicMeta.title || "",
          artist: ch.musicMeta.artist || "",
          album: ch.musicMeta.album || "",
          coverUrl: ch.musicMeta.coverUrl || "",
          videoId: ch.musicMeta.videoId || "",
          hasLyrics: Boolean(ch.musicMeta.hasLyrics || ch.musicMeta.assPath),
        }
      : undefined;

    return {
      id: ch.id,
      seriesId: ch.seriesId || undefined,
      type: ch.type,
      provider: ch.provider || undefined,
      name: ch.name,
      group: ch.group || "",
      logo: ch.logo || "",
      isLive: ch.isLive,
      isMusic: Boolean(ch.isMusic),
      durationSec: ch.durationSec || 0,
      clipPlatform: ch.clipPlatform || undefined,
      sourceUrl: safeSourceUrl || undefined,
      musicMeta: safeMusicMeta,
    };
  }

  getStatus() {
    const uptimeMs =
      this.state.startedAt && ["running", "reconnecting"].includes(this.state.status)
        ? Date.now() - this.state.startedAt
        : 0;

    const ctx = this.state.playback?.seriesContext;
    const epIdx = ctx?.episodeIndex ?? -1;
    const epList = Array.isArray(ctx?.episodes) ? ctx.episodes : [];
    const hasPrevEpisode = Boolean(ctx && epIdx > 0);
    const hasNextEpisode = Boolean(ctx && epIdx >= 0 && epIdx + 1 < epList.length);

    return {
      status: this.state.status,
      audioOnly: Boolean(this.state.audioOnly),
      channel: this._sanitizeChannelForClient(this.state.channel),
      voice: { ...this.voiceState },
      quality: { ...this.quality },
      baseQuality: { ...this.baseQuality },
      autoSportFpsApplied: this.state.autoSportFpsApplied,
      autoFpsLabel: this.state.autoFpsLabel || (this.state.autoSportFpsApplied ? "Auto 50 FPS" : ""),
      sourceFps: this.state.sourceFps,
      loopMode: this.loopMode,
      codec: this.videoCodec,
      encoder: this.config.stream.videoEncoder,
      x264Preset: this.config.stream.x264Preset,
      ffmpegMode: this.config.stream.ffmpegMode,
      audioBitrate: this.config.stream.audioBitrate,
      volume: this.volumePercent,
      uptimeMs,
      ffmpegPid: this.state.ffmpegPid,
      ffmpegStats: { ...this.state.ffmpegStats },
      playback: {
        ...this.state.playback,
        seriesContext: ctx
          ? {
              seriesId: ctx.seriesId,
              seriesName: ctx.seriesName,
              season: ctx.season,
              episodeIndex: epIdx,
              totalEpisodes: epList.length,
            }
          : null,
        hasPrevEpisode,
        hasNextEpisode,
        prevEpisodeTitle: hasPrevEpisode ? epList[epIdx - 1]?.title || "" : "",
        nextEpisodeTitle: hasNextEpisode ? epList[epIdx + 1]?.title || "" : "",
      },
      queueCount: this.queue.length,
      epgNow: this.state.epgNow,
      intermissionActive: Boolean(this.state.intermissionActive),
      intermissionMessage: this.state.intermissionMessage || "",
      freezeRecoveries: Number(this.state.freezeRecoveries || 0),
      pauseIntermissionScreen: Boolean(this.pauseIntermissionScreen),
      autoFreezeFallback: Boolean(this.autoFreezeFallback),
      webrtc: this.getWebRtcDiagnostics(),
      retryCount: this.state.retryCount,
      maxAutoRetries: this.config.stream.maxAutoRetries,
      lastError: this.state.lastError,
    };
  }

  async shutdown() {
    logger.info("Arrêt propre du StreamManager en cours...");
    this._clearRetryTimer();
    this._clearTelemetryTimer();
    this._persistCurrentVodProgress();
    this._sessionId += 1;
    await this._stopStreamInternal();
    this._safeLeaveVoice();
  }

  // ============================================================================
  // MÉTHODES INTERNES — PIPELINE FFMPEG, WEBRTC, FALLBACK & WATCHDOG
  // ============================================================================

  _getMediaKey(channel) {
    if (!channel) return "";
    return `${channel.type || "live"}:${channel.id}`;
  }

  _persistCurrentVodProgress() {
    if (!this.stateStore || !this.state.channel || !this.state.playback.isVod) return;
    this.stateStore.saveResumePosition(this._getMediaKey(this.state.channel), {
      positionSec: this.state.playback.positionSec,
      durationSec: this.state.playback.durationSec,
      name: this.state.channel.name,
    });
  }

  _isChannelAudioOnly(channel) {
    return Boolean(channel && (channel.isMusic || channel.type === "music") && this.musicAudioOnly);
  }

  _hasReusableGoLive(desiredCodec = this.videoCodec) {
    return Boolean(getReusableGoLiveConn(this.streamer, desiredCodec));
  }

  _clampVodSeekSec(positionSec, durationSec) {
    const pos = Math.max(0, Math.floor(Number(positionSec) || 0));
    const dur = Math.max(0, Math.floor(Number(durationSec) || 0));
    if (dur > 5) return Math.min(pos, Math.max(0, dur - 3));
    return pos;
  }

  /**
   * Relance le média courant (seek, pistes, volume, qualité, bascule audio/vidéo)
   * en conservant le Go Live ouvert avec une carte de transition chaque fois que possible.
   */
  async _restartCurrentStreamWithTransition(
    currentChannel,
    savedPlayback,
    { forceRecreateGoLive = false, transitionMessage = "" } = {}
  ) {
    const targetIsAudioOnly = this._isChannelAudioOnly(currentChannel);
    const wasAudioOnly = Boolean(this.state.audioOnly);
    const hadGoLive = Boolean(this.streamer?.voiceConnection?.streamConnection);
    const canKeepGoLive =
      !forceRecreateGoLive && !targetIsAudioOnly && this._hasReusableGoLive();

    this._clearRetryTimer();
    await this._stopStreamInternal({
      keepPlayback: true,
      keepGoLive: canKeepGoLive,
      silent: true,
    });
    this.state.playback = savedPlayback;

    if (canKeepGoLive) {
      await this._startTransitionCard(currentChannel, {
        customMessage: transitionMessage || "Mise à jour du flux…",
      }).catch((err) => {
        logger.debug(`Carte de transition ignorée : ${err.message}`);
      });
    } else if (hadGoLive && targetIsAudioOnly) {
      // Transition Go Live (vidéo) -> Audio vocal seul : laisse Discord clore STREAM_DELETE
      await this._delay(350);
    } else if (wasAudioOnly && !targetIsAudioOnly) {
      // Transition Audio vocal seul -> Go Live (vidéo) : laisse speaking vocal se stabiliser
      await this._delay(250);
    } else {
      await this._delay(200);
    }

    await this._launchStreamPipeline(currentChannel);
  }

  _shouldKeepGoLiveOnExit(channel) {
    if (this._keepGoLiveOnNextAbort) return true;
    if (!this.voiceState.channelId) return false;

    if (this.state.playback.isVod) {
      if (this.loopMode === "one" || this.loopMode === "all") {
        return !this._isChannelAudioOnly(channel);
      }
      if (this.queue.length > 0) {
        const nextQ = this.queue[0];
        const nextIsAudioOnly = Boolean(
          (nextQ?.type === "music" || nextQ?.type === "radio") && this.musicAudioOnly
        );
        if (!nextIsAudioOnly) return true;
      }
      const ctx = this.state.playback?.seriesContext;
      if (
        this.autoNextEpisode &&
        ctx &&
        Array.isArray(ctx.episodes) &&
        (ctx.episodeIndex ?? 0) + 1 < ctx.episodes.length
      ) {
        return true;
      }
      if (this.autoNextYoutube && this.mediaProviders && channel?.type === "youtube" && channel?.id) {
        return true;
      }
      if (this.autoMusicRadio && !this.musicAudioOnly && this.mediaProviders && channel?.type === "music") {
        return true;
      }
      return false;
    }

    // Sur flux Live : maintient le Go Live ouvert si une reconnexion ou un fallback auto est prévu
    return this.state.retryCount < this.config.stream.maxAutoRetries || this._fallbackQueue.length > 0;
  }

  _hasActiveStream() {
    return Boolean(
      this._activeAbortController ||
        this._activeFfmpegProcess ||
        ["starting", "running", "reconnecting"].includes(this.state.status)
    );
  }

  async _launchStreamPipeline(iptvChannel) {
    const sessionId = ++this._sessionId;
    const abortController = new AbortController();
    this._activeAbortController = abortController;
    this._stderrBuffer = "";

    this.state.status = "starting";
    this.state.channel = iptvChannel;
    this.state.startedAt = Date.now();
    this.state.ffmpegPid = null;
    this.state.ffmpegStats = {
      frame: 0,
      fps: 0,
      bitrate: "N/A",
      speed: "N/A",
      time: "00:00:00",
      mediaTimeSec: 0,
      lastWarning: null,
    };

    const isMusicChannel = Boolean(iptvChannel.isMusic || iptvChannel.type === "music");
    const isAudioOnly = Boolean(isMusicChannel && this.musicAudioOnly);
    this.state.audioOnly = isAudioOnly;

    // Génère les paroles synchronisées (.ass) + pré-rend la carte TV statique PNG UNE seule fois (~100ms)
    if (this._activeMusicAssPath) {
      fs.promises.unlink(this._activeMusicAssPath).catch(() => {});
      this._activeMusicAssPath = null;
    }
    if (this._activeMusicCardPath) {
      fs.promises.unlink(this._activeMusicCardPath).catch(() => {});
      this._activeMusicCardPath = null;
    }
    if (isMusicChannel && !isAudioOnly) {
      if (
        this.musicLyrics &&
        Array.isArray(iptvChannel.musicMeta?.lrcEntries) &&
        iptvChannel.musicMeta.lrcEntries.length > 0
      ) {
        this._activeMusicAssPath = await generateSyncedAssFile(iptvChannel.musicMeta.lrcEntries, {
          width: this.quality.width,
          height: this.quality.height,
          seekOffsetSec: this.state.playback.seekOffsetSec || 0,
          trackId: iptvChannel.id,
        }).catch(() => null);
      }

      this._activeMusicCardPath = await renderMusicTvCardImage(this.config.stream.ffmpegPath, iptvChannel, {
        width: this.quality.width,
        height: this.quality.height,
        hasLyrics: Boolean(this._activeMusicAssPath),
        nextUpTitle: this.queue[0]?.name || "",
      }).catch((err) => {
        logger.debug(`Pré-rendu carte TV Musique ignoré (repli filtre direct) : ${err.message}`);
        return null;
      });
    }

    const seekNote =
      this.state.playback.isVod && this.state.playback.seekOffsetSec > 0
        ? `, seek=${this.state.playback.seekOffsetSec}s`
        : "";
    const effectiveFps = isMusicChannel ? 15 : this.quality.fps;
    const encLabel =
      this.config.stream.videoEncoder === "software"
        ? `x264/${this.config.stream.x264Preset}`
        : this.config.stream.videoEncoder;
    logger.info(
      isAudioOnly
        ? `Lancement AUDIO VOCAL de "${iptvChannel.name}" (Opus ${this.config.stream.audioBitrate}k, vol=${this.volumePercent}%${seekNote}, sans partage d'écran)...`
        : `Lancement de "${iptvChannel.name}" (${this.quality.resolution} @ ${effectiveFps}fps, ` +
            `${this.quality.bitrateVideo}k, vol=${this.volumePercent}%${seekNote}, encodeur=${encLabel})...`
    );

    this._lastKeyframeAnnexB = null;
    let outputStream;

    if (this.config.stream.ffmpegMode === "prepare" && !isMusicChannel && !iptvChannel.audioUrl) {
      const prepared = this._startPrepareStreamPipeline(iptvChannel, abortController.signal);
      outputStream = prepared.output;
    } else {
      const ffmpegProc = this._spawnOptimizedFfmpeg(iptvChannel, sessionId, { audioOnly: isAudioOnly });
      this._activeFfmpegProcess = ffmpegProc;
      this.state.ffmpegPid = ffmpegProc.pid ?? null;
      outputStream = ffmpegProc.stdout;
    }

    this._activeOutputStream = outputStream;
    this.state.status = "running";
    this.events.emit("trackChanged", iptvChannel);
    this._emitStatus();

    this._resetRtcCounters();
    this._startTelemetryTimer(sessionId);

    const runnerPromise = isAudioOnly
      ? this._playVoiceAudioOnly(outputStream, abortController.signal)
      : runSmoothGoLiveStream(
          outputStream,
          this.streamer,
          {
            width: this.quality.width,
            height: this.quality.height,
            frameRate: effectiveFps,
            codecFallback: this.videoCodec,
            isLive: !this.state.playback.isVod,
            reuseExistingStream: true,
            shouldKeepStreamOnExit: () => this._shouldKeepGoLiveOnExit(iptvChannel),
            onBeforeAttach: () => this._stopTransitionCard({ keepGoLive: true }),
            onWebRtcConn: (conn) => this._instrumentWebRtcConn(conn),
            onKeyframe: (buf) => {
              this._lastKeyframeAnnexB = buf;
            },
          },
          abortController.signal
        );

    const playPromise = runnerPromise
      .then(() => {
        if (sessionId !== this._sessionId) return;
        if (this.state.playback.isVod) {
          logger.info(`Fin de lecture VOD : "${iptvChannel.name}".`);
          this._handleNaturalVodEnd(sessionId, iptvChannel);
          return;
        }
        logger.warn(`Le flux "${iptvChannel.name}" s'est terminé de manière inattendue.`);
        this._handleUnexpectedTermination(sessionId, iptvChannel, "Fin inattendue du flux IPTV.");
      })
      .catch((err) => {
        if (sessionId !== this._sessionId || abortController.signal.aborted) {
          logger.debug("playStream interrompu proprement suite à un arrêt volontaire.");
          return;
        }
        const message = sanitizeSecrets(err?.message || String(err));
        logger.error(`Erreur pendant playStream : ${message}`);
        this._handleUnexpectedTermination(sessionId, iptvChannel, message);
      });

    this._activePlayPromise = playPromise;
  }

  /**
   * Diffuse uniquement l'audio Opus directement dans le salon vocal (sans lancer de Go Live / partage d'écran) :
   * tout le monde dans le salon vocal entend la musique immédiatement sans rien cliquer !
   */
  async _playVoiceAudioOnly(inputStream, cancelSignal) {
    cancelSignal?.throwIfAborted();
    let voiceConn = this.streamer?.voiceConnection;
    if (!voiceConn || !voiceConn.webRtcConn) {
      throw new Error("Le bot n'est pas connecté à un salon vocal.");
    }

    // Coupe une éventuelle carte de transition ou un ancien Go Live avant d'envoyer sur le vocal
    await this._stopTransitionCard({ keepGoLive: false });
    try {
      if (voiceConn.streamConnection && typeof this.streamer.stopStream === "function") {
        this.streamer.stopStream();
        await this._delay(250);
      }
    } catch {
      // ignore
    }
    cancelSignal?.throwIfAborted();

    // Attend que le canal WebRTC vocal soit "connected" ; si la connexion vocale idle a expiré
    // pendant un long Go Live vidéo, on reconnecte proprement le salon vocal pour éviter tout silence !
    let conn = voiceConn.webRtcConn;
    if (typeof conn.ready === "boolean" && !conn.ready) {
      const waitDeadline = Date.now() + 2500;
      while (!conn.ready && Date.now() < waitDeadline) {
        cancelSignal?.throwIfAborted();
        await this._delay(50);
      }
      if (!conn.ready && this.voiceState.guildId && this.voiceState.channelId) {
        logger.warn("Connexion WebRTC vocale inactive après Go Live : reconnexion vocale propre...");
        try {
          this.streamer.leaveVoice();
        } catch {
          // ignore
        }
        await this._delay(300);
        cancelSignal?.throwIfAborted();
        await this.streamer.joinVoice(this.voiceState.guildId, this.voiceState.channelId);
        voiceConn = this.streamer?.voiceConnection;
        if (!voiceConn?.webRtcConn) {
          throw new Error("Impossible de rétablir la connexion vocale pour l'audio.");
        }
        conn = voiceConn.webRtcConn;
        const reconnectDeadline = Date.now() + 4000;
        while (typeof conn.ready === "boolean" && !conn.ready && Date.now() < reconnectDeadline) {
          cancelSignal?.throwIfAborted();
          await this._delay(50);
        }
      }
    }

    this._instrumentWebRtcConn(conn);
    if (!conn._audioPacketizer) {
      conn.setPacketizer("H264");
    }
    try {
      if (typeof conn.mediaConnection?.setVideoAttributes === "function") {
        conn.mediaConnection.setVideoAttributes(false);
      }
    } catch {
      // ignore
    }

    // Tampon léger 256 Ko + SmoothMediaWritable compensé Windows (50.0 aFps stables, zéro micro-coupure)
    const bufferedAudioInput = new PassThrough({ highWaterMark: 256 * 1024 });
    inputStream.pipe(bufferedAudioInput);

    const stopInput = () => {
      try {
        inputStream.unpipe(bufferedAudioInput);
      } catch {
        // ignore
      }
      try {
        bufferedAudioInput.destroy();
      } catch {
        // ignore
      }
    };

    // Débloque demux() immédiatement si l'utilisateur bascule ou stoppe pendant le démarrage FFmpeg
    const onEarlyAbort = () => stopInput();
    cancelSignal?.addEventListener("abort", onEarlyAbort, { once: true });

    let audio;
    try {
      ({ audio } = await demux(bufferedAudioInput, { format: "nut" }));
    } catch (err) {
      cancelSignal?.removeEventListener("abort", onEarlyAbort);
      stopInput();
      throw err;
    }
    cancelSignal?.removeEventListener("abort", onEarlyAbort);
    if (cancelSignal?.aborted) {
      stopInput();
      throw cancelSignal.reason || new Error("Aborted");
    }
    if (!audio) {
      stopInput();
      throw new Error("Aucune piste audio trouvée dans le flux musical.");
    }

    conn.mediaConnection.setSpeaking(true);
    const aStream = new SmoothMediaWritable({
      type: "audio",
      highWaterMark: 24,
      sendFn: (frame, ft) => conn.sendAudioFrame(frame, ft),
    });
    audio.stream.pipe(aStream);

    return new Promise((resolve, reject) => {
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          audio.stream.unpipe(aStream);
          aStream.destroy();
        } catch {
          // ignore
        }
        stopInput();
        try {
          conn.mediaConnection.setSpeaking(false);
        } catch {
          // ignore
        }
      };

      cancelSignal?.addEventListener(
        "abort",
        () => {
          cleanup();
          reject(cancelSignal.reason || new Error("Aborted"));
        },
        { once: true }
      );

      aStream.once("finish", () => {
        if (cancelSignal?.aborted) return;
        cleanup();
        resolve();
      });

      aStream.once("error", (err) => {
        cleanup();
        reject(err);
      });
    });
  }

  _spawnOptimizedFfmpeg(iptvChannel, sessionId, { audioOnly = false } = {}) {
    const ffmpegPath = this.config.stream.ffmpegPath;
    const effectiveStreamConfig = {
      ...this.config.stream,
      videoCodec: this.videoCodec,
    };

    const selectedSubTrack =
      this.state.playback.selectedSubtitleIndex >= 0
        ? this.state.playback.subtitleTracks[this.state.playback.selectedSubtitleIndex] || null
        : null;

    const fullArgs = buildFfmpegArgs(
      iptvChannel,
      this.quality,
      effectiveStreamConfig,
      this.config.iptv,
      {
        seekSec: this.state.playback.isVod ? this.state.playback.seekOffsetSec : 0,
        forceVod: Boolean(this.state.playback.isVod),
        audioOnly,
        audioIndex: this.state.playback.selectedAudioIndex || 0,
        subtitleTrack: selectedSubTrack,
        volumePercent: this.volumePercent,
        logoMask: this.logoMask,
        screenText: this.screenText,
        musicAssPath: this._activeMusicAssPath,
        musicCardPath: this._activeMusicCardPath,
        nextUpTitle: this.queue[0]?.name || "",
      }
    );

    logger.debug(`Commande FFmpeg lancée : ${ffmpegPath} ${fullArgs.join(" ")}`);

    const proc = spawn(ffmpegPath, fullArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    proc.stderr.on("data", (chunk) => {
      if (sessionId !== this._sessionId) return;
      this._handleFfmpegStderrChunk(chunk.toString("utf8"));
    });

    proc.on("error", (err) => {
      if (sessionId !== this._sessionId) return;
      const msg = sanitizeSecrets(err.message);
      logger.error(`Erreur processus FFmpeg : ${msg}`);
      this.state.lastError = msg;
    });

    proc.on("exit", (code, signal) => {
      if (sessionId !== this._sessionId) return;
      logger.info(`Processus FFmpeg (PID ${proc.pid}) arrêté (code=${code}, signal=${signal}).`);
      if (this._activeFfmpegProcess === proc) {
        this._activeFfmpegProcess = null;
        this.state.ffmpegPid = null;
      }
    });

    proc.stdout.on("error", (err) => {
      if (err?.code !== "EPIPE" && err?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
        logger.debug(`Erreur stdout FFmpeg : ${err.message}`);
      }
    });

    return proc;
  }

  _startPrepareStreamPipeline(iptvChannel, signal) {
    const { width, height, fps, bitrateVideo, bitrateVideoMax } = this.quality;
    const { videoEncoder, x264Preset, audioBitrate } = this.config.stream;

    let encoder;
    if (videoEncoder === "nvenc" && Encoders.nvenc) {
      encoder = Encoders.nvenc();
    } else if (videoEncoder === "vaapi" && Encoders.vaapi) {
      encoder = Encoders.vaapi();
    } else {
      encoder = Encoders.software({ x264: { preset: x264Preset } });
    }

    const normalizedCodec =
      typeof Utils?.normalizeVideoCodec === "function"
        ? Utils.normalizeVideoCodec(this.videoCodec)
        : this.videoCodec;

    return prepareStream(
      iptvChannel.url,
      {
        encoder,
        width,
        height,
        frameRate: fps,
        bitrateVideo,
        bitrateVideoMax,
        bitrateAudio: audioBitrate,
        includeAudio: true,
        videoCodec: normalizedCodec,
        customHeaders: {
          "User-Agent": iptvChannel.headers?.["User-Agent"] || this.config.iptv.userAgent,
        },
        customInputOptions: [
          "-reconnect",
          "1",
          "-reconnect_streamed",
          "1",
          "-reconnect_at_eof",
          "1",
          "-reconnect_delay_max",
          "5",
          "-rw_timeout",
          "15000000",
        ],
      },
      signal
    );
  }

  _handleFfmpegStderrChunk(chunkText) {
    this._stderrBuffer += chunkText;
    const parts = this._stderrBuffer.split(/[\r\n]+/);
    this._stderrBuffer = parts.pop() ?? "";

    for (const rawLine of parts) {
      const line = rawLine.trim();
      if (!line) continue;

      if (
        (line.startsWith("frame=") && line.includes("fps=")) ||
        (line.startsWith("size=") && line.includes("time="))
      ) {
        const frameMatch = /frame=\s*(\d+)/.exec(line);
        const fpsMatch = /fps=\s*([\d.]+)/.exec(line);
        const bitrateMatch = /bitrate=\s*([^\s]+)/.exec(line);
        const speedMatch = /speed=\s*([^\s]+)/.exec(line);
        const timeMatch = /time=\s*([^\s]+)/.exec(line);

        if (frameMatch) this.state.ffmpegStats.frame = Number.parseInt(frameMatch[1], 10);
        if (fpsMatch) this.state.ffmpegStats.fps = Number.parseFloat(fpsMatch[1]);
        if (bitrateMatch) this.state.ffmpegStats.bitrate = bitrateMatch[1];
        if (speedMatch) this.state.ffmpegStats.speed = speedMatch[1];
        if (timeMatch) {
          this.state.ffmpegStats.time = timeMatch[1];
          const sec = Math.floor(parseHmsToSeconds(timeMatch[1]));
          this.state.ffmpegStats.mediaTimeSec = sec;
          if (this.state.playback.isVod) {
            this.state.playback.positionSec = this.state.playback.seekOffsetSec + sec;
          }
        }
      } else {
        const clean = sanitizeSecrets(line);
        if (!clean) continue;

        const isBenign = BENIGN_FFMPEG_PATTERNS.some((pattern) => pattern.test(clean));
        if (isBenign) {
          logger.debug(`[FFmpeg] ${clean}`);
        } else {
          this.state.ffmpegStats.lastWarning = clean.slice(0, 180);
          logger.warn(`[FFmpeg] ${clean}`);
        }
      }
    }
  }

  _resetRtcCounters() {
    this._rtcCounters = {
      vSent: 0,
      vDropped: 0,
      vBytes: 0,
      vMaxBytes: 0,
      aSent: 0,
      lastSnapshotAt: Date.now(),
      lastRates: { vFps: 0, aFps: 0, vKbps: 0, vMaxKB: 0, vDropped: 0 },
    };
  }

  _instrumentWebRtcConn(rtc) {
    if (!rtc || rtc.__iptvInstrumented) return;
    rtc.__iptvInstrumented = true;

    const patchPacer = () => {
      if (!rtc._videoPacer || rtc._videoPacer.__patched) return;

      const realPacer = rtc._videoPacer;
      const isWin = process.platform === "win32";
      const factor = isWin ? 12 : 2;
      const minFloor = isWin ? 60_000_000 : 10_000_000;

      rtc._videoPacer = {
        __patched: true,
        setBitrate(bps) {
          const boosted = Math.max(minFloor, Math.round(bps * factor));
          return realPacer.setBitrate(boosted);
        },
      };

      realPacer.setBitrate(minFloor);

      // Ne modifie playoutDelay que sur la connexion Go Live (laisse la faible latence vocale 0..1 intacte)
      const isStreamConn = rtc.mediaConnection?.constructor?.name === "StreamConnection";
      const bufMs = this.config.stream.viewerBufferMs ?? 150;
      if (isStreamConn) {
        const minUnits = Math.round(bufMs / 10);
        const maxUnits = Math.max(30, minUnits + 25);
        for (const rtpCfg of [rtc._videoPacketizer?.rtpConfig, rtc._audioPacketizer?.rtpConfig]) {
          if (rtpCfg) {
            rtpCfg.playoutDelayMin = minUnits;
            rtpCfg.playoutDelayMax = maxUnits;
          }
        }
        logger.info(
          `PacingHandler WebRTC optimisé (${isWin ? "Windows timer-fix x12, min 60Mbps" : "Linux x2, min 10Mbps"}, tampon A/V=${bufMs}ms).`
        );
      }
    };

    const origSetPacketizer = rtc.setPacketizer.bind(rtc);
    rtc.setPacketizer = (...args) => {
      const res = origSetPacketizer(...args);
      patchPacer();
      return res;
    };

    if (rtc._videoPacer) {
      patchPacer();
    }

    const origSendVideo = rtc.sendVideoFrame.bind(rtc);
    const origSendAudio = rtc.sendAudioFrame.bind(rtc);

    rtc.sendVideoFrame = (frame, frametime) => {
      if (rtc.ready && rtc._videoPacketizer) {
        this._rtcCounters.vSent += 1;
        this._rtcCounters.vBytes += frame.length;
        if (frame.length > this._rtcCounters.vMaxBytes) {
          this._rtcCounters.vMaxBytes = frame.length;
        }
      } else {
        this._rtcCounters.vDropped += 1;
      }
      return origSendVideo(frame, frametime);
    };

    rtc.sendAudioFrame = (frame, frametime) => {
      if (rtc.ready && rtc._audioPacketizer) {
        this._rtcCounters.aSent += 1;
      }
      return origSendAudio(frame, frametime);
    };
  }

  _startTelemetryTimer(sessionId) {
    this._clearTelemetryTimer();
    let ticks = 0;
    let lastObservedFrame = -1;
    let stalledTicks = 0;
    this._telemetryTimer = setInterval(() => {
      if (sessionId !== this._sessionId || this.state.status !== "running") return;
      ticks += 1;
      if (ticks % 3 === 0 && this.state.channel) {
        this.stateStore?.recordPlaybackSeconds(this.state.channel, 15);
      }

      const targetRtc = this.state.audioOnly
        ? this.streamer?.voiceConnection?.webRtcConn
        : this.streamer?.voiceConnection?.streamConnection?.webRtcConn;
      if (targetRtc) {
        this._instrumentWebRtcConn(targetRtc);
      }

      const now = Date.now();
      const elapsedSec = Math.max(0.5, (now - this._rtcCounters.lastSnapshotAt) / 1000);

      const rates = {
        vFps: Number((this._rtcCounters.vSent / elapsedSec).toFixed(1)),
        aFps: Number((this._rtcCounters.aSent / elapsedSec).toFixed(1)),
        vKbps: Math.round((this._rtcCounters.vBytes * 8) / (elapsedSec * 1000)),
        vMaxKB: Number((this._rtcCounters.vMaxBytes / 1024).toFixed(1)),
        vDropped: this._rtcCounters.vDropped,
      };
      this._rtcCounters.lastRates = rates;
      this._rtcCounters.vSent = 0;
      this._rtcCounters.vDropped = 0;
      this._rtcCounters.vBytes = 0;
      this._rtcCounters.vMaxBytes = 0;
      this._rtcCounters.aSent = 0;
      this._rtcCounters.lastSnapshotAt = now;

      // Sauvegarde périodique de la reprise VOD (toutes les 10s)
      if (ticks % 2 === 0 && this.state.playback.isVod) {
        this._persistCurrentVodProgress();
      }

      const st = this.state.ffmpegStats;
      const rtc = this.getWebRtcDiagnostics();
      const memRssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);

      // Watchdog anti-freeze (flux Live vidéo figé >= 15s consécutives)
      if (
        this.autoFreezeFallback &&
        !this.state.audioOnly &&
        !this.state.playback.isVod &&
        !this.state.intermissionActive &&
        ticks >= 2
      ) {
        const curFrame = Number(st.frame || 0);
        const isFrozen =
          (curFrame === lastObservedFrame && rates.vFps < 1) ||
          (rtc.streamRtcState === "connected" && rates.vFps < 1);
        if (isFrozen) {
          stalledTicks += 1;
          if (stalledTicks >= 3) {
            stalledTicks = 0;
            this._handleStreamFreeze(sessionId, this.state.channel);
            return;
          }
        } else {
          stalledTicks = 0;
        }
        lastObservedFrame = curFrame;
      }

      const sample = {
        ts: now,
        vFps: rates.vFps,
        aFps: rates.aFps,
        ffFps: Number(st.fps || 0),
        targetFps: this.quality.fps,
        vKbps: rates.vKbps,
        vMaxKB: rates.vMaxKB,
        vDropped: rates.vDropped,
        memRssMb,
        dave: rtc.daveReady,
        speed: st.speed,
      };
      this._telemetryHistory.push(sample);
      if (this._telemetryHistory.length > 60) {
        this._telemetryHistory.shift();
      }
      this.events.emit("telemetry", sample);

      if (this.state.audioOnly) {
        logger.info(
          `[Telemetry] AudioVocal(br=${st.bitrate}, spd=${st.speed}) | ` +
            `VoiceWebRTC(${rtc.voiceRtcState}, aFps=${rates.aFps}) | DAVE=${Boolean(this.streamer?.voiceConnection?.daveReady) ? "on" : "off"}`
        );
      } else {
        logger.info(
          `[Telemetry] FFmpeg(fps=${st.fps}, br=${st.bitrate}, spd=${st.speed}) | ` +
            `WebRTC(${rtc.streamRtcState}, vFps=${rates.vFps}, aFps=${rates.aFps}, ${rates.vKbps}kbps, max=${rates.vMaxKB}KB, drop=${rates.vDropped}) | ` +
            `Codec=${this.videoCodec} | DAVE=${rtc.daveReady ? "on" : "off"}`
        );
      }
      this._emitStatus();
    }, 5000);
  }

  _clearTelemetryTimer() {
    if (this._telemetryTimer) {
      clearInterval(this._telemetryTimer);
      this._telemetryTimer = null;
    }
  }

  /**
   * Watchdog anti-freeze : détecte un flux figé et bascule automatiquement sur une variante
   * de secours (FHD -> HD / backup) ou relance proprement la chaîne.
   */
  _handleStreamFreeze(sessionId, frozenChannel) {
    if (sessionId !== this._sessionId || !frozenChannel) return;
    this._clearTelemetryTimer();
    this.state.freezeRecoveries = (this.state.freezeRecoveries || 0) + 1;

    this._withLock(async () => {
      if (sessionId !== this._sessionId) return;

      // Complète la file de fallback si vide (chaînes IPTV live)
      if (this._fallbackQueue.length === 0 && this.iptvService && frozenChannel.type === "live") {
        const extra = await this.iptvService.getFallbackCandidates(frozenChannel, 3).catch(() => []);
        if (extra.length > 0) this._fallbackQueue.push(...extra);
      }

      const nextCandidate = this._fallbackQueue.shift() || null;
      if (nextCandidate && this.voiceState.channelId) {
        logger.warn(
          `[Watchdog] Flux figé détecté sur "${frozenChannel.name}" -> Auto-fallback vers "${nextCandidate.name}".`
        );
        this.stateStore?.recordEvent({
          type: "fallback",
          title: `Watchdog anti-freeze : ${nextCandidate.name}`,
          details: `"${frozenChannel.name}" figé -> bascule auto vers "${nextCandidate.name}"`,
          source: "auto",
        });
        const keepGoLive = this._hasReusableGoLive();
        await this._cleanupActiveResources({ keepGoLive });
        if (keepGoLive) {
          await this._startTransitionCard(nextCandidate, {
            customMessage: "Bascule automatique sur une source de secours…",
          }).catch(() => {});
        }
        this.state.retryCount = 0;
        await this._launchStreamPipeline(nextCandidate);
        return;
      }

      logger.warn(`[Watchdog] Flux figé détecté sur "${frozenChannel.name}" -> reconnexion automatique...`);
      this.stateStore?.recordEvent({
        type: "fallback",
        title: `Watchdog anti-freeze : reconnexion`,
        details: `Reconnexion automatique de "${frozenChannel.name}" après gel vidéo`,
        source: "auto",
      });
      const keepGoLive = this._hasReusableGoLive();
      await this._cleanupActiveResources({ keepGoLive });
      if (keepGoLive) {
        await this._startTransitionCard(frozenChannel, {
          customMessage: "Reconnexion automatique en cours…",
        }).catch(() => {});
      }
      await this._launchStreamPipeline(frozenChannel);
    }).catch((err) => {
      logger.error(`Échec récupération anti-freeze : ${err.message}`);
    });
  }

  /**
   * Gère une coupure involontaire :
   * 1) Si échec immédiat sur une chaîne Live (HTTP 4XX/458/Invalid data) et qu'une variante fallback existe,
   *    bascule AUTOMATIQUEMENT sur la variante suivante !
   * 2) Sinon, tente jusqu'à MAX_AUTO_RETRIES reconnexions progressives.
   */
  _handleUnexpectedTermination(sessionId, iptvChannel, reason) {
    if (sessionId !== this._sessionId) return;

    this._clearTelemetryTimer();
    this.state.lastError = reason;

    const ranMs = this.state.startedAt ? Date.now() - this.state.startedAt : 0;
    const lastWarn = this.state.ffmpegStats.lastWarning || "";
    const looksDeadOnStart =
      ranMs < 8000 &&
      (/4XX|403|404|458|5XX|Invalid data|Server returned/i.test(reason) ||
        /4XX|403|404|458|5XX|Server returned/i.test(lastWarn));

    // Auto-fallback sur la variante suivante si le flux est mort au démarrage
    if (looksDeadOnStart && this._fallbackQueue.length > 0 && this.voiceState.channelId) {
      const nextCandidate = this._fallbackQueue.shift();
      logger.warn(
        `Flux "${iptvChannel.name}" indisponible (${lastWarn || reason}) -> Auto-fallback vers "${nextCandidate.name}"...`
      );
      this.stateStore?.recordEvent({
        type: "fallback",
        title: `Auto-fallback : ${nextCandidate.name}`,
        details: `Remplace "${iptvChannel.name}" (flux indisponible)`,
        source: "panel",
      });
      this.state.status = "reconnecting";
      this._emitStatus();

      this._retryTimer = setTimeout(() => {
        this._retryTimer = null;
        this._withLock(async () => {
          if (sessionId !== this._sessionId || !this.voiceState.channelId) return;
          const keepGoLive = !this._isChannelAudioOnly(nextCandidate) && this._hasReusableGoLive();
          await this._cleanupActiveResources({ keepGoLive });
          if (keepGoLive) {
            await this._startTransitionCard(nextCandidate, {
              customMessage: "Bascule vers source de secours…",
            }).catch(() => {});
          }
          this.state.retryCount = 0;
          await this._launchStreamPipeline(nextCandidate);
        }).catch((err) => {
          logger.error(`Échec lors de l'auto-fallback : ${err.message}`);
        });
      }, 1000);
      return;
    }

    const maxRetries = this.config.stream.maxAutoRetries;
    if (this.state.retryCount < maxRetries && this.voiceState.channelId) {
      this.state.retryCount += 1;
      this.state.status = "reconnecting";
      this._emitStatus();
      const delayMs = this.config.stream.retryDelayMs * this.state.retryCount;

      logger.warn(
        `Tentative de reconnexion auto ${this.state.retryCount}/${maxRetries} pour "${iptvChannel.name}" dans ${delayMs}ms...`
      );

      this._retryTimer = setTimeout(() => {
        this._retryTimer = null;
        this._withLock(async () => {
          if (sessionId !== this._sessionId || !this.voiceState.channelId) return;
          if (this.state.playback.isVod) {
            this.state.playback.seekOffsetSec = this._clampVodSeekSec(
              this.state.playback.positionSec,
              this.state.playback.durationSec
            );
          }
          const keepGoLive = !this._isChannelAudioOnly(iptvChannel) && this._hasReusableGoLive();
          await this._cleanupActiveResources({ keepGoLive });
          if (keepGoLive) {
            await this._startTransitionCard(iptvChannel, {
              customMessage: `Reconnexion (${this.state.retryCount}/${maxRetries})…`,
            }).catch(() => {});
          }
          await this._launchStreamPipeline(iptvChannel);
        }).catch((err) => {
          logger.error(`Échec lors de la reconnexion automatique : ${err.message}`);
        });
      }, delayMs);
    } else {
      logger.error(
        `Abandon du stream "${iptvChannel.name}" après ${this.state.retryCount} reconnexion(s).`
      );
      this._cleanupActiveResources({ keepGoLive: false }).finally(() => {
        if (sessionId === this._sessionId) {
          this.state.status = "error";
          this._emitStatus();
        }
      });
    }
  }

  async _stopStreamInternal({ keepPlayback = false, keepGoLive = false, silent = false } = {}) {
    this._sessionId += 1;
    this._clearTelemetryTimer();
    if (!silent) {
      this.state.status = "stopping";
    }
    await this._cleanupActiveResources({ keepGoLive });

    if (!silent) {
      this.state.status = "idle";
      this.state.channel = null;
      this.state.startedAt = null;
    }
    this.state.ffmpegPid = null;
    this.state.retryCount = 0;
    this.state.epgNow = null;
    this.state.intermissionActive = false;
    this.state.intermissionMessage = "";
    if (this._activeIntermissionCardPath) {
      fs.promises.unlink(this._activeIntermissionCardPath).catch(() => {});
      this._activeIntermissionCardPath = null;
    }
    this._lastKeyframeAnnexB = null;
    this._previewCache.buffer = null;
    this._previewCache.ts = 0;
    this._stderrBuffer = "";
    this.state.ffmpegStats = {
      frame: 0,
      fps: 0,
      bitrate: "N/A",
      speed: "N/A",
      time: "00:00:00",
      mediaTimeSec: 0,
      lastWarning: null,
    };
    if (!keepPlayback) {
      this.state.audioOnly = false;
      this.state.autoSportFpsApplied = false;
      this.state.sourceFps = 0;
      this.state.playback = {
        isVod: false,
        paused: false,
        durationSec: 0,
        seekOffsetSec: 0,
        positionSec: 0,
        audioTracks: [],
        subtitleTracks: [],
        selectedAudioIndex: 0,
        selectedSubtitleIndex: -1,
        seriesContext: null,
      };
    }
    if (!silent) {
      this._emitStatus();
    }
  }

  _handleNaturalVodEnd(sessionId, finishedChannel) {
    // Marque la lecture VOD comme terminée dans StateStore
    if (this.stateStore && finishedChannel) {
      const dur = this.state.playback.durationSec || this.state.playback.positionSec || 100;
      this.stateStore.saveResumePosition(this._getMediaKey(finishedChannel), {
        positionSec: dur,
        durationSec: dur,
        name: finishedChannel.name,
      });
    }

    const ctx = this.state.playback?.seriesContext;
    const isLoopOne = this.loopMode === "one";
    const isLoopAll = this.loopMode === "all";
    const hasQueue = this.queue.length > 0;
    const hasNextEp = Boolean(
      this.autoNextEpisode &&
        ctx &&
        Array.isArray(ctx.episodes) &&
        (ctx.episodeIndex ?? 0) + 1 < ctx.episodes.length
    );
    const canAutoYt = Boolean(
      this.autoNextYoutube && this.mediaProviders && finishedChannel?.type === "youtube" && finishedChannel?.id
    );
    const canAutoRadio = Boolean(
      this.autoMusicRadio && this.mediaProviders && finishedChannel?.type === "music"
    );

    if (isLoopOne || hasQueue || isLoopAll || hasNextEp || canAutoYt || canAutoRadio) {
      this._withLock(async () => {
        if (sessionId !== this._sessionId) return;
        const target =
          this._lastVoiceTarget ||
          (this.voiceState.channelId
            ? {
                guild: { id: this.voiceState.guildId, name: this.voiceState.guildName },
                channel: { id: this.voiceState.channelId, name: this.voiceState.channelName },
              }
            : null);

        if (!target) {
          await this._stopStreamInternal();
          return;
        }

        // Répéter le titre en cours (Loop One)
        if (isLoopOne && finishedChannel) {
          logger.info(`Boucle (1) : relance de "${finishedChannel.name}".`);
          await this._startChannelUnlocked(target, finishedChannel, {
            seriesContext: ctx,
            startAtSec: 0,
            autoResume: false,
          });
          return;
        }

        // Si Loop All actif, remet le média terminé en fin de file avant de dépiler le suivant
        if (isLoopAll && finishedChannel) {
          this.enqueue({
            type: finishedChannel.type,
            id: finishedChannel.id,
            name: finishedChannel.name,
            group: finishedChannel.group,
            logo: finishedChannel.logo,
            url: finishedChannel.sourceUrl || finishedChannel.url,
            track: finishedChannel.musicMeta
              ? {
                  id: finishedChannel.id,
                  provider: finishedChannel.musicMeta.provider,
                  title: finishedChannel.musicMeta.title,
                  artist: finishedChannel.musicMeta.artist,
                  album: finishedChannel.musicMeta.album,
                  cover: finishedChannel.musicMeta.coverUrl,
                  durationSec: finishedChannel.durationSec,
                  videoId: finishedChannel.musicMeta.videoId,
                  url: finishedChannel.sourceUrl,
                }
              : null,
          });
        }

        if (this.queue.length > 0) {
          const nextItem = this.queue.shift();
          this.events.emit("queue", this.getQueue());
          const playable = await this._resolveQueueItem(nextItem);
          if (playable) {
            logger.info(`File d'attente : enchaînement automatique sur "${playable.name}".`);
            this.stateStore?.recordEvent({
              type: "queue",
              title: `Enchaînement file : ${playable.name}`,
              details: `Suite à "${finishedChannel.name}"`,
              source: "auto",
            });
            const fallbacks =
              playable.type === "live" && this.iptvService
                ? await this.iptvService.getFallbackCandidates(playable, 3)
                : [];
            await this._startChannelUnlocked(target, playable, {
              fallbackCandidates: fallbacks,
              seriesContext: nextItem.seriesContext || null,
            });
            return;
          }
        }

        if (hasNextEp) {
          const nextIdx = (ctx.episodeIndex ?? 0) + 1;
          const nextEp = ctx.episodes[nextIdx];
          const playable = {
            id: String(nextEp.id),
            type: "episode",
            name: `${ctx.seriesName ? `${ctx.seriesName} — ` : ""}${nextEp.title}`,
            group: nextEp.group || ctx.seriesName || "Série",
            logo: nextEp.logo || finishedChannel.logo || "",
            url: nextEp.url,
            headers: {},
          };
          logger.info(`Auto-Next Série : passage automatique à "${playable.name}".`);
          this.stateStore?.recordEvent({
            type: "autonext",
            title: `Épisode suivant : ${playable.name}`,
            details: `Auto-Next activé`,
            source: "auto",
          });
          await this._startChannelUnlocked(target, playable, {
            seriesContext: { ...ctx, episodeIndex: nextIdx },
            startAtSec: 0,
            autoResume: false,
          });
          return;
        }

        if (canAutoYt) {
          const related = await this.mediaProviders.getYouTubeRelated(finishedChannel.id);
          const watchedIds = new Set(
            (this.stateStore?.getMediaHistory("youtube") || []).map((h) => String(h.id))
          );
          const pick = related.find((v) => !watchedIds.has(String(v.id))) || related[0];
          if (pick) {
            const playable = await this.mediaProviders.resolveYouTubePlayable(pick.id);
            logger.info(`Auto-Next YouTube : passage automatique à "${playable.name}".`);
            this.stateStore?.recordEvent({
              type: "autonext",
              title: `YouTube Auto-Next : ${playable.name}`,
              source: "auto",
            });
            this.stateStore?.recordMediaHistory("youtube", {
              id: playable.id,
              title: playable.name,
              channelName: pick.channelName,
              thumbnail: playable.logo,
              durationText: pick.durationText,
              url: playable.sourceUrl,
            });
            await this._startChannelUnlocked(target, playable, { startAtSec: 0, autoResume: false });
            return;
          }
        }

        if (canAutoRadio) {
          const nextTrack = await this.mediaProviders.getNextRadioTrack(finishedChannel.musicMeta);
          if (nextTrack) {
            const playable = await this.mediaProviders.resolveMusicPlayable(nextTrack, {
              fetchLyrics: this.musicLyrics,
            });
            logger.info(`Radio automatique Musique : "${playable.name}".`);
            this.stateStore?.recordEvent({
              type: "radio",
              title: `Radio auto : ${playable.name}`,
              source: "auto",
            });
            this.stateStore?.recordMediaHistory("music", {
              id: nextTrack.id,
              provider: nextTrack.provider,
              title: nextTrack.title,
              artist: nextTrack.artist,
              album: nextTrack.album,
              cover: nextTrack.cover,
              durationSec: nextTrack.durationSec,
              durationText: nextTrack.durationText,
              videoId: nextTrack.videoId || "",
              url: nextTrack.url || "",
            });
            await this._startChannelUnlocked(target, playable, { startAtSec: 0, autoResume: false });
            return;
          }
        }

        await this._stopStreamInternal();
      }).catch((err) => {
        logger.error(`Erreur lors de l'enchaînement automatique VOD : ${err.message}`);
      });
      return;
    }

    // Fin normale sans enchaînement : notifie AutomationService (ex: Sleep Timer fin de film)
    this._stopStreamInternal().finally(() => {
      this.events.emit("vodFinished", finishedChannel);
    });
  }

  async _cleanupActiveResources({ keepGoLive = false } = {}) {
    this._keepGoLiveOnNextAbort = Boolean(keepGoLive);

    try {
      await this._stopTransitionCard({ keepGoLive });

      if (this._activeAbortController) {
        try {
          this._activeAbortController.abort();
        } catch {
          // ignore
        }
        this._activeAbortController = null;
      }

      if (this._activeOutputStream) {
        try {
          this._activeOutputStream.destroy();
        } catch {
          // ignore
        }
        this._activeOutputStream = null;
      }

      const proc = this._activeFfmpegProcess;
      this._activeFfmpegProcess = null;
      this.state.ffmpegPid = null;

      if (proc) {
        await this._terminateProcess(proc);
      }

      if (!keepGoLive) {
        try {
          if (typeof this.streamer.stopStream === "function") {
            this.streamer.stopStream();
          }
        } catch {
          // ignore
        }
      }

      if (this._activePlayPromise) {
        await Promise.race([this._activePlayPromise.catch(() => {}), this._delay(1000)]);
        this._activePlayPromise = null;
      }
    } finally {
      this._keepGoLiveOnNextAbort = false;
    }
  }

  async _terminateProcess(proc) {
    if (proc.exitCode !== null || proc.killed) return;

    const pid = proc.pid;
    logger.debug(`Arrêt du processus FFmpeg (PID ${pid})...`);

    const exited = new Promise((resolve) => {
      proc.once("exit", () => resolve(true));
      proc.once("close", () => resolve(true));
    });

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write("q\n");
        proc.stdin.end();
      }
    } catch {
      // ignore
    }

    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }

    const graceful = await Promise.race([exited, this._delay(1500).then(() => false)]);
    if (graceful || proc.exitCode !== null) return;

    logger.warn(`FFmpeg (PID ${pid}) ne répond pas à SIGTERM : arrêt forcé.`);
    if (process.platform === "win32" && pid) {
      await new Promise((resolve) => {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("close", resolve);
        killer.on("error", resolve);
      });
    } else {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }

    await Promise.race([exited, this._delay(1000)]);
  }

  _safeLeaveVoice() {
    try {
      this.streamer.leaveVoice();
    } catch (err) {
      logger.debug(`leaveVoice ignoré : ${err?.message || err}`);
    }
    this.voiceState = {
      guildId: null,
      guildName: null,
      channelId: null,
      channelName: null,
    };
    this._emitStatus();
  }

  _clearRetryTimer() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  }

  _delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

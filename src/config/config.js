import dotenv from "dotenv";
import { setLogLevel } from "../utils/logger.js";

dotenv.config();

/**
 * Profils qualité pré-calibrés pour le streaming Discord Go Live (WebRTC).
 * Bitrates calculés pour un rendu net sur du sport/TV en direct sans saturer l'upload.
 */
export const QUALITY_PRESETS = {
  "720p_25": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 25,
    bitrateVideo: 2400,
    bitrateVideoMax: 2800,
  },
  "720p_30": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 30,
    bitrateVideo: 2800,
    bitrateVideoMax: 3200,
  },
  "720p_50": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 50,
    bitrateVideo: 4000,
    bitrateVideoMax: 4600,
  },
  "720p_60": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 60,
    bitrateVideo: 4500,
    bitrateVideoMax: 5200,
  },
  "1080p_25": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 25,
    bitrateVideo: 4000,
    bitrateVideoMax: 4600,
  },
  "1080p_30": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateVideo: 4500,
    bitrateVideoMax: 5200,
  },
  "1080p_50": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 50,
    bitrateVideo: 6000,
    bitrateVideoMax: 6800,
  },
  "1080p_60": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateVideo: 6500,
    bitrateVideoMax: 7500,
  },
};

/**
 * Retourne un profil qualité valide à partir d'une résolution et d'un FPS.
 * @param {string} resolution - "720p" | "1080p"
 * @param {number|string} fps - 30 | 60
 */
export function resolveQualityPreset(resolution, fps) {
  const res = String(resolution || "").toLowerCase().trim();
  const parsedFps = Number(fps);
  const key = `${res}_${parsedFps}`;
  return QUALITY_PRESETS[key] || null;
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === "") return defaultValue;
  return ["true", "1", "yes", "on"].includes(String(value).toLowerCase().trim());
}

function parsePositiveInt(value, defaultValue) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function loadConfig() {
  const logLevel = (process.env.LOG_LEVEL || "info").toLowerCase().trim();
  setLogLevel(logLevel);

  const userToken = (process.env.USER_TOKEN || "").trim();
  const ownerId = (process.env.OWNER_ID || "").trim();
  const prefix = (process.env.COMMAND_PREFIX || "!").trim();

  const iptvMode = (process.env.IPTV_MODE || "xtream").toLowerCase().trim();
  const xtreamHost = (process.env.XTREAM_HOST || "").trim().replace(/\/+$/, "");
  const xtreamUsername = (process.env.XTREAM_USERNAME || "").trim();
  const xtreamPassword = (process.env.XTREAM_PASSWORD || "").trim();
  const xtreamOutputFormat = (process.env.XTREAM_OUTPUT_FORMAT || "ts").toLowerCase().trim();
  const m3uUrl = (process.env.M3U_URL || "").trim();
  const m3uPath = (process.env.M3U_PATH || "").trim();

  const defaultResolution = (process.env.DEFAULT_RESOLUTION || "1080p").toLowerCase().trim();
  const defaultFps = parsePositiveInt(process.env.DEFAULT_FPS, 30);
  const defaultQuality =
    resolveQualityPreset(defaultResolution, defaultFps) || QUALITY_PRESETS["1080p_30"];

  const videoCodec = (process.env.VIDEO_CODEC || "H264").toUpperCase().trim();
  const videoEncoder = (process.env.VIDEO_ENCODER || "software").toLowerCase().trim();
  const x264Preset = (process.env.X264_PRESET || "superfast").toLowerCase().trim();
  const audioBitrate = parsePositiveInt(process.env.AUDIO_BITRATE, 192);
  const ffmpegMode = (process.env.FFMPEG_MODE || "custom").toLowerCase().trim();
  const ffmpegPath = (process.env.FFMPEG_PATH || "ffmpeg").trim();
  const streamPreview = parseBool(process.env.STREAM_PREVIEW, false);
  const viewerBufferMs = Math.min(1000, Math.max(0, Number.parseInt(process.env.VIEWER_BUFFER_MS ?? "150", 10) || 0));

  // Validation stricte au démarrage pour éviter les erreurs silencieuses
  const errors = [];

  if (!userToken || userToken === "COLLER_VOTRE_TOKEN_UTILISATEUR_ICI") {
    errors.push("USER_TOKEN est manquant ou non configuré dans le fichier .env.");
  }
  if (!ownerId || !/^\d{17,20}$/.test(ownerId)) {
    errors.push("OWNER_ID doit être un identifiant Discord numérique valide (17 à 20 chiffres).");
  }

  if (iptvMode === "xtream") {
    if (!xtreamHost || !xtreamUsername || !xtreamPassword) {
      errors.push(
        "Mode IPTV_MODE=xtream actif : XTREAM_HOST, XTREAM_USERNAME et XTREAM_PASSWORD sont obligatoires."
      );
    }
    if (!["ts", "m3u8"].includes(xtreamOutputFormat)) {
      errors.push('XTREAM_OUTPUT_FORMAT doit être "ts" ou "m3u8".');
    }
  } else if (iptvMode === "m3u") {
    if (!m3uUrl && !m3uPath) {
      errors.push("Mode IPTV_MODE=m3u actif : renseignez M3U_URL ou M3U_PATH.");
    }
  } else {
    errors.push('IPTV_MODE invalide : utilisez "xtream" ou "m3u".');
  }

  if (!["H264", "VP8"].includes(videoCodec)) {
    errors.push('VIDEO_CODEC invalide : utilisez "H264" ou "VP8".');
  }

  if (!["software", "nvenc", "vaapi", "qsv"].includes(videoEncoder)) {
    errors.push('VIDEO_ENCODER invalide : utilisez "software", "nvenc", "vaapi" ou "qsv".');
  }

  if (!["custom", "prepare"].includes(ffmpegMode)) {
    errors.push('FFMPEG_MODE invalide : utilisez "custom" ou "prepare".');
  }

  if (/[\r\n]/.test(ffmpegPath)) {
    errors.push(
      'FFMPEG_PATH contient un retour à la ligne (probable "\\n" interprété entre guillemets doubles dans .env). ' +
        "Supprimez les guillemets ou utilisez des slashs '/' (ex: C:/chemin/vers/ffmpeg.exe)."
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Configuration invalide (.env) :\n- ${errors.join("\n- ")}\nCopiez .env.example en .env et remplissez vos accès.`
    );
  }

  return {
    discord: {
      userToken,
      ownerId,
      prefix,
    },
    iptv: {
      mode: iptvMode,
      xtream: {
        host: xtreamHost,
        username: xtreamUsername,
        password: xtreamPassword,
        outputFormat: xtreamOutputFormat,
      },
      m3u: {
        url: m3uUrl,
        path: m3uPath,
      },
      cacheTtlMs: parsePositiveInt(process.env.IPTV_CACHE_TTL_MINUTES, 60) * 60 * 1000,
      userAgent: (process.env.IPTV_USER_AGENT || "VLC/3.0.20 LibVLC/3.0.20").trim(),
      preferredLang: (process.env.IPTV_PREFERRED_LANG || "FR").toUpperCase().trim(),
    },
    stream: {
      defaultQuality,
      videoCodec,
      videoEncoder,
      x264Preset,
      audioBitrate,
      ffmpegMode,
      ffmpegPath,
      streamPreview,
      viewerBufferMs,
      stopLeavesVoice: parseBool(process.env.STOP_LEAVES_VOICE, false),
      maxAutoRetries: parsePositiveInt(process.env.MAX_AUTO_RETRIES, 3),
      retryDelayMs: parsePositiveInt(process.env.RETRY_DELAY_MS, 3000),
    },
    web: {
      enabled: parseBool(process.env.WEB_ENABLED, true),
      host: (process.env.WEB_HOST || "127.0.0.1").trim(),
      port: parsePositiveInt(process.env.WEB_PORT, 3000),
    },
    logLevel,
  };
}

export const config = loadConfig();

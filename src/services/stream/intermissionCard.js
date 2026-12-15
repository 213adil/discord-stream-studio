import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOverlayFilters,
  detectSystemFontFile,
  escapeDrawtext,
  escapeFilterPath,
} from "./ffmpegUtils.js";

function formatShortHms(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

/**
 * Construit les filtres FFmpeg d'une carte PNG « Pause Cinéma / Entracte » ou « Changement de flux »
 * (rendue 1 seule fois en ~100ms).
 */
export function buildIntermissionFilterGraph({
  mode = "pause",
  title = "Lecture en pause",
  subtitle = "",
  nextUpTitle = "",
  positionSec = 0,
  durationSec = 0,
  customMessage = "",
  width = 1920,
  height = 1080,
} = {}) {
  const isTransition = mode === "transition";
  const fontFile = detectSystemFontFile();
  const fontArg = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : "";

  const padX = Math.round(width * 0.08);
  const badgeW = Math.round(width * (isTransition ? 0.36 : 0.24));
  const badgeH = Math.round(height * 0.055);
  const badgeY = Math.round(height * 0.24);

  const badgePx = Math.max(16, Math.round(height * 0.024));
  const titlePx = Math.max(30, Math.round(height * 0.052));
  const subPx = Math.max(18, Math.round(height * 0.028));
  const smallPx = Math.max(15, Math.round(height * 0.022));

  const accentTop = isTransition ? "0x38bdf8@0.95" : "0x9a7dff@0.95";
  const accentBadge = isTransition ? "0x0284c7@0.92" : "0x6d6af8@0.92";
  const accentBar = isTransition ? "0x38bdf8@1.0" : "0x9a7dff@1.0";

  const safeBadge = escapeDrawtext(
    isTransition ? "CHANGEMENT DE FLUX  ·  CHARGEMENT" : "PAUSE  ·  ENTRACTE"
  );
  const defaultTitle = isTransition ? "Chargement du flux..." : "Lecture en pause";
  const defaultSub = isTransition
    ? "Transition en cours — le Go Live reste actif."
    : "La diffusion reprend dans un instant — le Go Live reste actif.";

  const safeTitle = escapeDrawtext(String(title || defaultTitle).slice(0, 56));
  const safeSub = escapeDrawtext(String(customMessage || subtitle || defaultSub).slice(0, 88));

  const filters = [
    // Cadre central subtil façon écran cinéma
    `drawbox=x=${Math.round(width * 0.05)}:y=${Math.round(height * 0.14)}:w=${Math.round(width * 0.9)}:h=${Math.round(height * 0.72)}:color=0x131524@0.92:t=fill`,
    `drawbox=x=${Math.round(width * 0.05)}:y=${Math.round(height * 0.14)}:w=${Math.round(width * 0.9)}:h=4:color=${accentTop}:t=fill`,
    // Badge PAUSE · ENTRACTE ou CHANGEMENT DE FLUX
    `drawbox=x=${padX}:y=${badgeY}:w=${badgeW}:h=${badgeH}:color=${accentBadge}:t=fill`,
    `drawtext=${fontArg}expansion=none:text='${safeBadge}':x=${padX + 20}:y=${badgeY + Math.round((badgeH - badgePx) / 2)}:fontsize=${badgePx}:fontcolor=0xffffff`,
    // Titre principal
    `drawtext=${fontArg}expansion=none:text='${safeTitle}':x=${padX}:y=${Math.round(height * 0.36)}:fontsize=${titlePx}:fontcolor=0xf4f4f8`,
    // Sous-titre / message
    `drawtext=${fontArg}expansion=none:text='${safeSub}':x=${padX}:y=${Math.round(height * 0.47)}:fontsize=${subPx}:fontcolor=0xa1a4b8`,
  ];

  // Barre de progression VOD si applicable (ou indicateur de transition)
  if (!isTransition && durationSec > 0 && positionSec >= 0) {
    const pct = Math.min(1, Math.max(0, positionSec / durationSec));
    const barW = Math.round(width * 0.84);
    const barH = Math.max(8, Math.round(height * 0.012));
    const barY = Math.round(height * 0.60);
    const fillW = Math.max(4, Math.round(barW * pct));
    const posLabel = escapeDrawtext(
      `Position : ${formatShortHms(positionSec)} / ${formatShortHms(durationSec)} (${Math.round(pct * 100)}%)`
    );
    filters.push(`drawbox=x=${padX}:y=${barY}:w=${barW}:h=${barH}:color=0x2a2e45@1.0:t=fill`);
    filters.push(`drawbox=x=${padX}:y=${barY}:w=${fillW}:h=${barH}:color=${accentBar}:t=fill`);
    filters.push(
      `drawtext=${fontArg}expansion=none:text='${posLabel}':x=${padX}:y=${barY + barH + 14}:fontsize=${smallPx}:fontcolor=0xc7cbdf`
    );
  } else if (isTransition) {
    const barW = Math.round(width * 0.84);
    const barH = Math.max(6, Math.round(height * 0.009));
    const barY = Math.round(height * 0.61);
    const fillW = Math.round(barW * 0.35);
    const hintLabel = escapeDrawtext("Connexion au nouveau média en cours — ne quittez pas le stream.");
    filters.push(`drawbox=x=${padX}:y=${barY}:w=${barW}:h=${barH}:color=0x2a2e45@1.0:t=fill`);
    filters.push(`drawbox=x=${padX}:y=${barY}:w=${fillW}:h=${barH}:color=${accentBar}:t=fill`);
    filters.push(
      `drawtext=${fontArg}expansion=none:text='${hintLabel}':x=${padX}:y=${barY + barH + 14}:fontsize=${smallPx}:fontcolor=0x93c5fd`
    );
  }

  // Bandeau « À suivre : ... »
  const cleanNext = String(nextUpTitle || "").trim();
  if (cleanNext) {
    const safeNext = escapeDrawtext(`À suivre : ${cleanNext.slice(0, 68)}`);
    const nextY = Math.round(height * 0.74);
    filters.push(
      `drawbox=x=${padX}:y=${nextY}:w=${Math.round(width * 0.84)}:h=${Math.round(height * 0.065)}:color=0x0b0c15@0.85:t=fill`
    );
    filters.push(
      `drawtext=${fontArg}expansion=none:text='${safeNext}':x=${padX + 18}:y=${nextY + Math.round((height * 0.065 - smallPx) / 2)}:fontsize=${smallPx}:fontcolor=0xb4a2ff`
    );
  }

  return filters;
}

/**
 * Pré-rend l'écran d'entracte UNE seule fois en PNG (en ~150ms) pour zéro coût CPU en boucle.
 */
export async function renderIntermissionCardImage(ffmpegPath, options = {}) {
  const width = Number(options.width) || 1920;
  const height = Number(options.height) || 1080;
  const filters = buildIntermissionFilterGraph({ ...options, width, height });

  const outDir = path.join(os.tmpdir(), "discord-iptv-intermission");
  await fs.promises.mkdir(outDir, { recursive: true });
  const modePrefix = options.mode === "transition" ? "transition" : "pause";
  const hash = crypto
    .createHash("sha1")
    .update(`${modePrefix}|${options.title || ""}|${options.positionSec || 0}|${options.nextUpTitle || ""}|${Date.now()}`)
    .digest("hex")
    .slice(0, 12);
  const outPath = path.join(outDir, `${modePrefix}-${hash}.png`);

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=0x07070b:s=${width}x${height}:d=1`,
    "-vf",
    filters.join(","),
    "-frames:v",
    "1",
    outPath,
  ];

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let errText = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("Timeout pré-rendu carte d'entracte"));
    }, 6000);
    proc.stderr.on("data", (c) => (errText += c.toString("utf8")));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(outPath)) resolve();
      else reject(new Error(`Pré-rendu entracte échoué (code=${code}): ${errText.trim()}`));
    });
  });

  return outPath;
}

/**
 * Construit les arguments FFmpeg ultra-légers (5 FPS, silence Opus) pour diffuser la carte d'entracte
 * en gardant le Go Live Discord ouvert pendant la pause.
 */
export function buildIntermissionFfmpegArgs(cardPath, quality, streamConfig) {
  const fps = 5;
  const bitrateVideo = 600;
  const vbvBufSize = 400;
  const gopSize = fps;
  const { videoCodec, videoEncoder, x264Preset, audioBitrate } = streamConfig;

  const args = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-readrate",
    "1",
    "-loop",
    "1",
    "-framerate",
    String(fps),
    "-i",
    cardPath,
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=48000",
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-threads",
    "2",
    "-r",
    String(fps),
    "-fps_mode",
    "cfr",
  ];

  if (videoCodec === "VP8") {
    args.push(
      "-c:v", "libvpx", "-pix_fmt", "yuv420p", "-deadline", "realtime", "-cpu-used", "8",
      "-g", String(gopSize), "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else if (videoEncoder === "nvenc") {
    args.push(
      "-c:v", "h264_nvenc", "-preset", "p3", "-tune", "ull", "-rc", "cbr", "-cbr", "true",
      "-zerolatency", "1", "-rc-lookahead", "0", "-no-scenecut", "1", "-strict_gop", "1",
      "-multipass", "disabled", "-spatial-aq", "0", "-temporal-aq", "0",
      "-pix_fmt", "yuv420p", "-bf", "0", "-forced-idr", "1", "-g", String(gopSize),
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else {
    args.push(
      "-c:v", "libx264", "-preset", x264Preset || "ultrafast", "-profile:v", "main", "-pix_fmt", "yuv420p",
      "-bf", "0", "-forced-idr", "1", "-g", String(gopSize), "-keyint_min", String(gopSize),
      "-sc_threshold", "0", "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  }

  args.push(
    "-c:a", "libopus", "-ar", "48000", "-ac", "2", "-b:a", `${Math.min(96, audioBitrate || 96)}k`,
    "-frame_duration", "20", "-af", "asetpts=N/SR/TB",
    "-f", "nut", "-avoid_negative_ts", "make_zero", "-max_interleave_delta", "0",
    "-flush_packets", "1", "-max_muxing_queue_size", "512", "pipe:1"
  );

  return args;
}

/**
 * Décode UNE keyframe H.264 déjà en mémoire (issue du flux actif) en aperçu JPEG 480x270
 * -> ZERO connexion HTTP supplémentaire vers le serveur IPTV (évite tout kick max_connections=1) !
 */
export async function renderPreviewFromKeyframeBuffer(
  ffmpegPath,
  keyframeAnnexB,
  { width = 480, height = 270, timeoutMs = 4000 } = {}
) {
  if (!Buffer.isBuffer(keyframeAnnexB) || keyframeAnnexB.length < 32) {
    throw new Error("Aucune image clé disponible pour l'aperçu.");
  }

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "h264",
    "-i",
    "pipe:0",
    "-vf",
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=bilinear,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x07070b`,
    "-frames:v",
    "1",
    "-q:v",
    "6",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "pipe:1",
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    let errText = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("Timeout décodage aperçu live"));
    }, timeoutMs);

    proc.stdout.on("data", (d) => chunks.push(d));
    proc.stderr.on("data", (d) => (errText += d.toString("utf8")));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 100) resolve(buf);
      else reject(new Error(`Aperçu keyframe échoué (code=${code}): ${errText.trim().slice(0, 140)}`));
    });

    try {
      proc.stdin.end(keyframeAnnexB);
    } catch {
      // ignore
    }
  });
}

/**
 * Capture un aperçu JPEG léger (480x270) du flux ou de la carte active pour le panel web.
 * Respecte strictement la règle HLS (jamais -reconnect_at_eof 1 sur .m3u8).
 */
export async function captureLivePreviewJpeg(
  ffmpegPath,
  channel,
  { iptvConfig = {}, playbackOpts = {}, staticCardPath = null, width = 480, height = 270, timeoutMs = 5500 } = {}
) {
  const args = ["-hide_banner", "-loglevel", "error"];
  const vfParts = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=bilinear`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x07070b`,
  ];

  if (staticCardPath && fs.existsSync(staticCardPath)) {
    args.push("-i", staticCardPath);
  } else if (channel?.url) {
    const isHttp = /^https?:\/\//i.test(channel.url);
    const isVod = Boolean(playbackOpts.isVod);
    const seekSec = Math.max(0, Math.floor(Number(playbackOpts.positionSec) || 0));
    if (isVod && seekSec > 0) {
      args.push("-ss", String(seekSec));
    }
    if (isHttp) {
      const userAgent = channel.headers?.["User-Agent"] || iptvConfig.userAgent || "Mozilla/5.0";
      const referer = channel.headers?.["Referer"] || "";
      const cookieHeader = channel.headers?.["Cookie"] || "";
      const extraHeaders = [
        referer ? `Referer: ${referer}\r\n` : "",
        cookieHeader ? `Cookie: ${cookieHeader}\r\n` : "",
      ].join("");
      args.push("-user_agent", userAgent, "-rw_timeout", "4000000");
      if (extraHeaders) args.push("-headers", extraHeaders);
    }
    args.push("-probesize", "1000000", "-analyzeduration", "1000000", "-i", channel.url);

    // Applique aussi les overlays (masque logo / texte écran) sur l'aperçu live pour pouvoir les régler en direct !
    const overlays = buildOverlayFilters(width, height, playbackOpts.logoMask, playbackOpts.screenText);
    if (overlays.length > 0) {
      vfParts.push(...overlays);
    }
  } else {
    throw new Error("Aucune source active pour l'aperçu.");
  }

  args.push("-vf", vfParts.join(","), "-frames:v", "1", "-q:v", "6", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1");

  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    let errText = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("Timeout capture aperçu live"));
    }, timeoutMs);

    proc.stdout.on("data", (d) => chunks.push(d));
    proc.stderr.on("data", (d) => (errText += d.toString("utf8")));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 100) resolve(buf);
      else reject(new Error(`Capture aperçu échouée (code=${code}): ${errText.trim().slice(0, 180)}`));
    });
  });
}

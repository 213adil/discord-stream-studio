import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger, sanitizeSecrets } from "../utils/logger.js";

const logger = createLogger("yt-dlp");

const BIN_DIR = path.resolve(process.cwd(), "data", "bin");
const LOCAL_BIN_NAME = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
const LOCAL_BIN_PATH = path.join(BIN_DIR, LOCAL_BIN_NAME);
const DOWNLOAD_URL =
  process.platform === "win32"
    ? "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
    : "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";

let resolvedPathCache = null;
let downloadPromise = null;

function testExecutable(binPath) {
  return new Promise((resolve) => {
    const proc = spawn(binPath, ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let out = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve(null);
    }, 15000);
    proc.stdout.on("data", (d) => (out += d.toString("utf8")));
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out.trim() : null);
    });
  });
}

/**
 * Localise `yt-dlp` (YTDLP_PATH, data/bin/yt-dlp, ou PATH système).
 * Si absent, télécharge automatiquement la release officielle GitHub dans data/bin/.
 */
export async function ensureYtDlp() {
  if (resolvedPathCache && (resolvedPathCache === "yt-dlp" || fs.existsSync(resolvedPathCache))) {
    return resolvedPathCache;
  }

  const candidates = [];
  if (process.env.YTDLP_PATH) candidates.push(process.env.YTDLP_PATH.trim());
  if (fs.existsSync(LOCAL_BIN_PATH)) candidates.push(LOCAL_BIN_PATH);
  candidates.push("yt-dlp");

  for (const cand of candidates) {
    const ver = await testExecutable(cand);
    if (ver) {
      resolvedPathCache = cand;
      logger.info(`yt-dlp prêt (${cand} · v${ver}).`);
      return cand;
    }
  }

  if (downloadPromise) return downloadPromise;

  downloadPromise = (async () => {
    logger.info(`yt-dlp absent du système : téléchargement automatique depuis GitHub (${LOCAL_BIN_NAME})...`);
    await fsp.mkdir(BIN_DIR, { recursive: true });
    const res = await fetch(DOWNLOAD_URL, {
      redirect: "follow",
      headers: { "User-Agent": "discord-iptv-streamer/1.0" },
    });
    if (!res.ok) {
      throw new Error(`Impossible de télécharger yt-dlp (HTTP ${res.status}).`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const tmpPath = `${LOCAL_BIN_PATH}.tmp`;
    await fsp.writeFile(tmpPath, buf);
    if (process.platform !== "win32") {
      await fsp.chmod(tmpPath, 0o755);
    }
    await fsp.rename(tmpPath, LOCAL_BIN_PATH);

    const ver = await testExecutable(LOCAL_BIN_PATH);
    if (!ver) {
      throw new Error("yt-dlp téléchargé mais impossible à exécuter.");
    }
    resolvedPathCache = LOCAL_BIN_PATH;
    logger.info(`yt-dlp installé dans data/bin/ (v${ver}).`);
    return LOCAL_BIN_PATH;
  })().finally(() => {
    downloadPromise = null;
  });

  return downloadPromise;
}

/**
 * Valide et nettoie une cible passée à yt-dlp (URL ou requête ytsearch:).
 */
export function sanitizeYtDlpTarget(rawTarget) {
  const clean = String(rawTarget || "").trim();
  if (!clean || /[\0\r\n]/.test(clean)) {
    throw new Error("Cible yt-dlp invalide.");
  }
  return clean;
}

/**
 * Exécute yt-dlp et retourne le JSON de métadonnées + URLs de flux directs.
 * Supporte cookies Netscape (YouTube), headers (Twitch auth-token) et sélection de format.
 */
export async function runYtDlpJson(target, options = {}) {
  const cleanTarget = sanitizeYtDlpTarget(target);
  const bin = await ensureYtDlp();
  const {
    format = "best",
    cookiesTxt = "",
    headers = {},
    timeoutMs = 25000,
    noPlaylist = true,
  } = options;

  let tmpCookieFile = null;
  const args = [
    "--no-warnings",
    "--no-check-certificates",
    "--force-ipv4",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
    "--dump-single-json",
    "--skip-download",
    "-f",
    format,
  ];

  if (noPlaylist) {
    args.push("--no-playlist");
  }

  if (cookiesTxt && cookiesTxt.trim().length > 10) {
    tmpCookieFile = path.join(
      os.tmpdir(),
      `ytdlp-cookies-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.txt`
    );
    await fsp.writeFile(tmpCookieFile, cookiesTxt, { encoding: "utf8", mode: 0o600 });
    args.push("--cookies", tmpCookieFile);
  }

  for (const [k, v] of Object.entries(headers || {})) {
    if (v) {
      const safeKey = String(k).replace(/[\r\n\0:]/g, "").trim();
      const safeVal = String(v).replace(/[\r\n\0]/g, "").trim();
      if (safeKey && safeVal) {
        args.push("--add-header", `${safeKey}:${safeVal}`);
      }
    }
  }

  // "--" empêche toute injection d'option CLI si target commence par "-" (ex: "--exec ...")
  args.push("--", cleanTarget);

  try {
    const stdout = await new Promise((resolve, reject) => {
      const proc = spawn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("Délai dépassé lors de la résolution du flux (yt-dlp)."));
      }, timeoutMs);

      proc.stdout.on("data", (d) => (out += d.toString("utf8")));
      proc.stderr.on("data", (d) => (err += d.toString("utf8")));

      proc.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && out.trim()) {
          resolve(out);
        } else {
          const cleanErr = sanitizeSecrets(
            (err || out || `yt-dlp a échoué (code ${code})`).split(/\r?\n/).filter(Boolean).slice(-2).join(" | ")
          );
          reject(new Error(cleanErr));
        }
      });
    });

    const parsed = JSON.parse(stdout);
    // Si ytsearch1: retourne une playlist de 1 entrée
    if (parsed && Array.isArray(parsed.entries) && parsed.entries.length > 0) {
      return parsed.entries[0];
    }
    return parsed;
  } finally {
    if (tmpCookieFile) {
      fsp.unlink(tmpCookieFile).catch(() => {});
    }
  }
}

/**
 * Extrait videoUrl, audioUrl et httpHeaders depuis l'objet JSON yt-dlp.
 */
export function extractStreamUrlsFromInfo(info) {
  if (!info || typeof info !== "object") {
    throw new Error("Métadonnées de flux introuvables.");
  }

  let videoUrl = "";
  let audioUrl = "";
  let httpHeaders = info.http_headers || {};

  if (Array.isArray(info.requested_formats) && info.requested_formats.length >= 2) {
    const vFmt = info.requested_formats.find((f) => f.vcodec && f.vcodec !== "none");
    const aFmt = info.requested_formats.find((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"));
    videoUrl = vFmt?.url || info.requested_formats[0]?.url || "";
    audioUrl = aFmt?.url || info.requested_formats[1]?.url || "";
    httpHeaders = vFmt?.http_headers || aFmt?.http_headers || httpHeaders;
  } else if (Array.isArray(info.requested_formats) && info.requested_formats.length === 1) {
    videoUrl = info.requested_formats[0].url || "";
    httpHeaders = info.requested_formats[0].http_headers || httpHeaders;
  } else if (info.url) {
    videoUrl = info.url;
  }

  if (!videoUrl) {
    throw new Error("Aucun flux média lisible trouvé pour cette source.");
  }

  const vFmt = Array.isArray(info.requested_formats)
    ? info.requested_formats.find((f) => f.vcodec && f.vcodec !== "none")
    : null;
  const detectedFps = Number(vFmt?.fps || info.fps || 0) || 0;

  return {
    videoUrl,
    audioUrl,
    headers: httpHeaders,
    title: info.title || info.fulltitle || "Média",
    uploader: info.uploader || info.channel || info.artist || "",
    durationSec: Number.isFinite(Number(info.duration)) ? Math.floor(Number(info.duration)) : 0,
    fps: detectedFps,
    isLive: Boolean(info.is_live),
    thumbnail: info.thumbnail || "",
    id: info.id || "",
    webpageUrl: info.webpage_url || "",
  };
}

/**
 * Résout rapidement une playlist YouTube complète sans télécharger les flux (`--flat-playlist`).
 */
export async function runYtDlpPlaylistJson(playlistUrl, { cookiesTxt = "", limit = 50, timeoutMs = 20000 } = {}) {
  const cleanUrl = sanitizeYtDlpTarget(playlistUrl);
  const bin = await ensureYtDlp();
  let tmpCookieFile = null;
  const args = [
    "--no-warnings",
    "--no-check-certificates",
    "--force-ipv4",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
    "--flat-playlist",
    "--dump-single-json",
    "--playlist-end",
    String(limit),
  ];

  if (cookiesTxt && cookiesTxt.trim().length > 10) {
    tmpCookieFile = path.join(
      os.tmpdir(),
      `ytdlp-pl-cookies-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.txt`
    );
    await fsp.writeFile(tmpCookieFile, cookiesTxt, { encoding: "utf8", mode: 0o600 });
    args.push("--cookies", tmpCookieFile);
  }

  args.push("--", cleanUrl);

  try {
    const stdout = await new Promise((resolve, reject) => {
      const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("Délai dépassé lors de la lecture de la playlist YouTube."));
      }, timeoutMs);

      proc.stdout.on("data", (d) => (out += d.toString("utf8")));
      proc.stderr.on("data", (d) => (err += d.toString("utf8")));
      proc.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && out.trim()) resolve(out);
        else reject(new Error(sanitizeSecrets(err || `yt-dlp playlist code ${code}`)));
      });
    });

    return JSON.parse(stdout);
  } finally {
    if (tmpCookieFile) fsp.unlink(tmpCookieFile).catch(() => {});
  }
}

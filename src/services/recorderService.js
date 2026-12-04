import { spawn } from "node:child_process";
import EventEmitter from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createLogger, sanitizeSecrets } from "../utils/logger.js";

const logger = createLogger("Recorder");

export function sanitizeRecordingBaseName(name) {
  return (
    String(name || "enregistrement")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "stream"
  );
}

/**
 * Construit les arguments FFmpeg de remux MP4 ultra-léger (copie vidéo sans ré-encodage).
 * Respecte strictement la règle HLS (jamais -reconnect_at_eof 1 sur .m3u8 / ARTE / Kick).
 */
export function buildRecorderFfmpegArgs(channel, outPath, { durationSec = 0, iptvConfig = {} } = {}) {
  const args = ["-hide_banner", "-loglevel", "warning", "-y"];
  const isHttp = /^https?:\/\//i.test(String(channel?.url || ""));
  const isHls =
    /\.m3u8(\?|$)|\/manifest\/|manifest-arte/i.test(String(channel?.url || "")) ||
    ["arte", "francetv", "kick"].includes(channel?.provider);

  if (isHttp) {
    const cleanHdr = (v) => String(v || "").replace(/[\r\n\0]+/g, "").trim();
    const userAgent = cleanHdr(channel.headers?.["User-Agent"] || iptvConfig.userAgent || "Mozilla/5.0");
    const referer = cleanHdr(channel.headers?.["Referer"] || "");
    const cookieHeader = cleanHdr(channel.headers?.["Cookie"] || "");
    const extraHeaders = [
      referer ? `Referer: ${referer}\r\n` : "",
      cookieHeader ? `Cookie: ${cookieHeader}\r\n` : "",
    ].join("");
    args.push(
      "-user_agent", userAgent,
      "-reconnect", "1",
      "-reconnect_streamed", "1",
      "-reconnect_delay_max", "5",
      "-rw_timeout", "15000000"
    );
    if (!isHls) {
      args.push("-reconnect_at_eof", "1");
    }
    if (extraHeaders) {
      args.push("-headers", extraHeaders);
    }
  }

  args.push("-i", channel.url);

  const hasSeparateAudio = Boolean(channel.audioUrl && channel.audioUrl !== channel.url);
  if (hasSeparateAudio) {
    args.push("-i", channel.audioUrl, "-map", "0:v:0?", "-map", "1:a:0?");
  } else {
    args.push("-map", "0:v:0?", "-map", "0:a:0?");
  }

  if (Number(durationSec) > 0) {
    args.push("-t", String(Math.min(7200, Math.max(5, Math.floor(Number(durationSec))))));
  }

  if (channel.isMusic || channel.type === "music") {
    args.push("-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", outPath);
  } else {
    args.push(
      "-c:v", "copy",
      "-c:a", "aac",
      "-b:a", "160k",
      "-movflags", "+faststart",
      outPath
    );
  }

  return args;
}

/**
 * Service d'enregistrement & Clip instantané (.mp4) vers data/recordings/.
 * Zéro ré-encodage vidéo (-c:v copy) → quasi 0 % CPU/GPU.
 */
export class RecorderService extends EventEmitter {
  /**
   * @param {{ config: any, stateStore?: import("./stateStore.js").StateStore, localLibrary?: import("./localLibraryService.js").LocalLibraryService, outputDir?: string }} deps
   */
  constructor({ config, stateStore = null, localLibrary = null, outputDir = null }) {
    super();
    this.config = config;
    this.stateStore = stateStore;
    this.localLibrary = localLibrary;
    this.outputDir = outputDir
      ? path.resolve(outputDir)
      : path.resolve(process.cwd(), "data", "recordings");

    this._activeProc = null;
    this._activeJob = null;
  }

  getStatus() {
    const job = this._activeJob;
    return {
      recording: Boolean(this._activeProc && job),
      isClip: Boolean(job?.isClip),
      title: job?.title || "",
      fileName: job?.fileName || "",
      startedAt: job?.startedAt || null,
      elapsedSec: job?.startedAt ? Math.max(0, Math.floor((Date.now() - job.startedAt) / 1000)) : 0,
      durationLimitSec: job?.durationLimitSec || 0,
      outputDir: this.outputDir,
    };
  }

  async startRecording(channel, { durationSec = 0, isClip = false } = {}) {
    if (this._activeProc) {
      throw new Error("Un enregistrement ou clip est déjà en cours. Arrête-le d'abord.");
    }
    if (!channel?.url) {
      throw new Error("Aucun flux actif avec URL valide à enregistrer.");
    }

    await fsp.mkdir(this.outputDir, { recursive: true });
    // Référence le dossier recordings dans la vidéothèque locale pour relecture 1-clic
    try {
      this.stateStore?.addLocalFolder?.(this.outputDir);
    } catch {
      // ignore
    }

    const now = new Date();
    const stamp = now
      .toISOString()
      .replace("T", "_")
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const prefix = isClip ? "CLIP" : "REC";
    const base = sanitizeRecordingBaseName(channel.name);
    const ext = channel.isMusic || channel.type === "music" ? ".m4a" : ".mp4";
    const fileName = `${prefix}_${stamp}_${base}${ext}`;
    const outPath = path.join(this.outputDir, fileName);

    const limitSec = Number(durationSec) > 0 ? Math.min(7200, Math.max(5, Math.floor(Number(durationSec)))) : 0;
    const args = buildRecorderFfmpegArgs(channel, outPath, {
      durationSec: limitSec,
      iptvConfig: this.config.iptv || {},
    });

    const proc = spawn(this.config.stream.ffmpegPath, args, {
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });

    const job = {
      title: channel.name || "Flux",
      fileName,
      outPath,
      isClip: Boolean(isClip),
      startedAt: Date.now(),
      durationLimitSec: limitSec,
      stderrTail: "",
    };

    this._activeProc = proc;
    this._activeJob = job;

    logger.info(
      `${isClip ? `Clip ${limitSec}s` : "Enregistrement"} démarré : "${job.title}" -> ${fileName}`
    );
    this.stateStore?.recordEvent({
      type: "recorder",
      title: isClip ? `Clip ${limitSec}s démarré` : "Enregistrement démarré",
      details: `${job.title} (${fileName})`,
      source: "panel",
    });
    this.emit("change", this.getStatus());

    proc.stderr.on("data", (chunk) => {
      job.stderrTail = (job.stderrTail + chunk.toString("utf8")).slice(-400);
    });

    proc.on("error", (err) => {
      logger.error(`Erreur FFmpeg Recorder : ${sanitizeSecrets(err.message)}`);
      if (this._activeProc === proc) {
        this._activeProc = null;
        this._activeJob = null;
        this.emit("change", this.getStatus());
      }
    });

    proc.on("close", (code) => {
      const finishedJob = job;
      if (this._activeProc === proc) {
        this._activeProc = null;
        this._activeJob = null;
      }
      const exists = fs.existsSync(finishedJob.outPath);
      const sizeBytes = exists ? fs.statSync(finishedJob.outPath).size : 0;
      if (exists && sizeBytes > 4096) {
        const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
        logger.info(
          `${finishedJob.isClip ? "Clip" : "Enregistrement"} terminé : ${finishedJob.fileName} (${sizeMb} Mo)`
        );
        this.stateStore?.recordEvent({
          type: "recorder",
          title: finishedJob.isClip ? "Clip sauvegardé" : "Enregistrement sauvegardé",
          details: `${finishedJob.fileName} (${sizeMb} Mo)`,
          source: "panel",
        });
      } else {
        if (exists) fs.unlinkSync(finishedJob.outPath);
        logger.warn(
          `Enregistrement interrompu sans données exploitables (code=${code}) : ${sanitizeSecrets(finishedJob.stderrTail)}`
        );
      }
      this.emit("change", this.getStatus());
    });

    return this.getStatus();
  }

  async stopRecording() {
    const proc = this._activeProc;
    const job = this._activeJob;
    if (!proc || !job) {
      return { stopped: false, status: this.getStatus() };
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once("close", finish);

      // Envoie 'q' à FFmpeg pour finaliser proprement les atomes MP4
      try {
        proc.stdin?.write("q\n");
        proc.stdin?.end();
      } catch {
        // ignore
      }

      const t1 = setTimeout(() => {
        if (!done) {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }, 2500);
      t1.unref?.();

      const t2 = setTimeout(() => {
        if (!done) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }
      }, 4500);
      t2.unref?.();
    });

    return { stopped: true, fileName: job.fileName, status: this.getStatus() };
  }

  async listRecordings() {
    if (!fs.existsSync(this.outputDir)) return [];
    const entries = await fsp.readdir(this.outputDir, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (![".mp4", ".m4a", ".mkv", ".ts"].includes(ext)) continue;
      const fullPath = path.join(this.outputDir, ent.name);
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (!stat) continue;
      items.push({
        fileName: ent.name,
        isClip: ent.name.startsWith("CLIP_"),
        sizeBytes: stat.size,
        sizeText: `${(stat.size / (1024 * 1024)).toFixed(1)} Mo`,
        mtimeMs: stat.mtimeMs,
        fullPath,
      });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, 50);
  }

  async deleteRecording(fileName) {
    const clean = path.basename(String(fileName || ""));
    if (!clean || clean !== fileName || clean.includes("..")) {
      throw new Error("Nom de fichier invalide.");
    }
    const target = path.join(this.outputDir, clean);
    if (!target.startsWith(this.outputDir) || !fs.existsSync(target)) {
      throw new Error("Enregistrement introuvable.");
    }
    await fsp.unlink(target);
    return this.listRecordings();
  }

  async shutdown() {
    if (this._activeProc) {
      await this.stopRecording().catch(() => {});
    }
  }
}

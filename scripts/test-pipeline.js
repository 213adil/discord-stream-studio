/**
 * Script de diagnostic & test bout-en-bout du pipeline FFmpeg -> NUT -> LibavDemuxer -> SPSVUIRewriter.
 *
 * Usage :
 *   npm test                        -> Teste sur un flux MPEG-TS synthétique 1080p généré localement
 *   npm test -- "canal + foot"      -> Teste directement sur une vraie chaîne de votre IPTV (.env) pendant 8s
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { demux } from "../node_modules/@dank074/discord-video-stream/dist/media/LibavDemuxer.js";
import {
  H264Helpers,
  H264NalUnitTypes,
  splitNalu,
} from "../node_modules/@dank074/discord-video-stream/dist/client/processing/AnnexBHelper.js";
import { rewriteSPSVUI } from "../node_modules/@dank074/discord-video-stream/dist/client/processing/SPSVUIRewriter.js";
import { config } from "../src/config/config.js";
import { IptvService } from "../src/services/iptvService.js";
import { buildFfmpegArgs } from "../src/services/streamManager.js";

const ffmpegPath = config.stream.ffmpegPath;

async function generateSyntheticTsFile(outPath) {
  console.log("[TEST] Génération d'un flux MPEG-TS 1080p test (5s, vidéo + audio 48kHz)...");
  await new Promise((resolve, reject) => {
    const proc = spawn(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1920x1080:rate=25:duration=5",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=5",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-f",
        "mpegts",
        outPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
    );

    let errText = "";
    proc.stderr.on("data", (d) => (errText += d.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Génération TS échouée (code ${code}): ${errText}`));
    });
  });
}

async function runPipelineTest() {
  const channelQuery = process.argv.slice(2).join(" ").trim();
  let testChannel;
  let tempFile = null;

  if (channelQuery) {
    console.log(`[TEST] Recherche de la chaîne IPTV "${channelQuery}"...`);
    const iptv = new IptvService(config.iptv);
    const ch = await iptv.findBestChannel(channelQuery);
    if (!ch) throw new Error(`Aucune chaîne trouvée pour "${channelQuery}"`);
    console.log(`[TEST] Chaîne trouvée : ${ch.name} (${ch.group})`);
    testChannel = ch;
  } else {
    tempFile = path.join(os.tmpdir(), `iptv-test-${Date.now()}.ts`);
    await generateSyntheticTsFile(tempFile);
    testChannel = { name: "Synthetic-1080p-TS", url: tempFile, headers: {} };
  }

  const quality = config.stream.defaultQuality;
  const args = buildFfmpegArgs(testChannel, quality, config.stream, config.iptv);

  console.log(
    `[TEST] Lancement pipeline FFmpeg (${quality.resolution} @ ${quality.fps}fps, ${quality.bitrateVideo}k, preset=${config.stream.x264Preset}, codec=${config.stream.videoCodec})...`
  );

  const startedAt = Date.now();
  const proc = spawn(ffmpegPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderrBuf = "";
  let lastSpeed = "N/A";
  let lastFps = 0;
  let lastBitrate = "N/A";
  const warnings = [];

  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    const lines = stderrBuf.split(/[\r\n]+/);
    stderrBuf = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("frame=")) {
        const fpsM = /fps=\s*([\d.]+)/.exec(t);
        const brM = /bitrate=\s*([^\s]+)/.exec(t);
        const spM = /speed=\s*([^\s]+)/.exec(t);
        if (fpsM) lastFps = Number.parseFloat(fpsM[1]);
        if (brM) lastBitrate = brM[1];
        if (spM) lastSpeed = spM[1];
      } else {
        warnings.push(t);
      }
    }
  });

  const { video, audio } = await demux(proc.stdout, { format: "nut" });
  const demuxMs = Date.now() - startedAt;

  if (!video) throw new Error("ÉCHEC : aucun flux vidéo détecté par LibavDemuxer !");
  console.log(
    `[TEST] Demux OK en ${demuxMs}ms | Vidéo: ${video.width}x${video.height} (${video.framerate_num}/${video.framerate_den} fps) | Audio: ${audio ? `${audio.sample_rate}Hz Opus` : "absent"}`
  );

  let videoPackets = 0;
  let audioPackets = 0;
  let spsChecked = 0;
  let idrCount = 0;
  let zeroDurationVideo = 0;
  let firstVideoPtsMs = null;
  let firstAudioPtsMs = null;
  let lastVideoPtsMs = null;
  let lastAudioPtsMs = null;
  let maxFrameBytes = 0;
  let totalVideoBytes = 0;
  const sampleVideoLogs = [];
  const sampleAudioLogs = [];

  await new Promise((resolve, reject) => {
    const testDurationMs = channelQuery ? 8000 : 4500;
    const stopTimer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      resolve();
    }, testDurationMs);

    video.stream.on("data", (pkt) => {
      try {
        videoPackets += 1;
        const ptsMs = (Number(pkt.pts) / pkt.timeBase.den) * pkt.timeBase.num * 1000;
        const frametimeMs = (Number(pkt.duration) / pkt.timeBase.den) * pkt.timeBase.num * 1000;
        if (firstVideoPtsMs === null) firstVideoPtsMs = ptsMs;
        lastVideoPtsMs = ptsMs;
        if (!Number.isFinite(frametimeMs) || frametimeMs <= 0) zeroDurationVideo += 1;

        const buf = Buffer.from(pkt.data);
        totalVideoBytes += buf.length;
        if (buf.length > maxFrameBytes) maxFrameBytes = buf.length;

        const naluTypes = [];
        if (config.stream.videoCodec === "H264") {
          for (const nalu of splitNalu(buf)) {
            const t = H264Helpers.getUnitType(nalu);
            naluTypes.push(t);
            if (t === H264NalUnitTypes.SPS) {
              rewriteSPSVUI(nalu);
              spsChecked += 1;
            }
            if (t === H264NalUnitTypes.CodedSliceIdr) {
              idrCount += 1;
            }
          }
        }

        if (sampleVideoLogs.length < 8) {
          sampleVideoLogs.push(
            `  V#${videoPackets}: pts=${ptsMs.toFixed(1)}ms dur=${pkt.duration} tb=${pkt.timeBase.num}/${pkt.timeBase.den} frametime=${frametimeMs.toFixed(2)}ms size=${buf.length}B nalus=[${naluTypes.join(",")}]`
          );
        }
        pkt.free();
      } catch (e) {
        clearTimeout(stopTimer);
        reject(e);
      }
    });

    if (audio) {
      audio.stream.on("data", (pkt) => {
        audioPackets += 1;
        const ptsMs = (Number(pkt.pts) / pkt.timeBase.den) * pkt.timeBase.num * 1000;
        const frametimeMs = (Number(pkt.duration) / pkt.timeBase.den) * pkt.timeBase.num * 1000;
        if (firstAudioPtsMs === null) firstAudioPtsMs = ptsMs;
        lastAudioPtsMs = ptsMs;
        if (sampleAudioLogs.length < 5) {
          sampleAudioLogs.push(
            `  A#${audioPackets}: pts=${ptsMs.toFixed(1)}ms dur=${pkt.duration} tb=${pkt.timeBase.num}/${pkt.timeBase.den} frametime=${frametimeMs.toFixed(2)}ms size=${pkt.data.length}B`
          );
        }
        pkt.free();
      });
    }

    video.stream.on("end", () => {
      clearTimeout(stopTimer);
      resolve();
    });
  });

  try {
    proc.kill("SIGKILL");
  } catch {
    // ignore
  }

  if (tempFile && fs.existsSync(tempFile)) {
    fs.unlinkSync(tempFile);
  }

  const initPtsDeltaMs =
    firstVideoPtsMs !== null && firstAudioPtsMs !== null
      ? Math.abs(firstVideoPtsMs - firstAudioPtsMs)
      : 0;

  console.log("\n--- Échantillon premiers paquets Vidéo ---");
  console.log(sampleVideoLogs.join("\n"));
  console.log("--- Échantillon premiers paquets Audio ---");
  console.log(sampleAudioLogs.join("\n"));

  console.log("\n================ RAPPORT DE TEST PIPELINE ================");
  console.log(`• Paquets vidéo reçus      : ${videoPackets} (duration<=0: ${zeroDurationVideo})`);
  console.log(`• Paquets audio reçus      : ${audioPackets}`);
  console.log(`• IDR / SPS validés WebRTC : IDR=${idrCount} | SPS=${spsChecked}`);
  console.log(
    `• Taille frame             : moy=${(totalVideoBytes / Math.max(1, videoPackets) / 1024).toFixed(1)} Ko | max=${(maxFrameBytes / 1024).toFixed(1)} Ko`
  );
  console.log(
    `• PTS début                : V=${firstVideoPtsMs?.toFixed(0) ?? "N/A"}ms | A=${firstAudioPtsMs?.toFixed(0) ?? "N/A"}ms | écart=${initPtsDeltaMs.toFixed(0)}ms`
  );
  console.log(
    `• PTS fin                  : V=${lastVideoPtsMs?.toFixed(0) ?? "N/A"}ms | A=${lastAudioPtsMs?.toFixed(0) ?? "N/A"}ms`
  );
  console.log(`• Perf FFmpeg              : fps=${lastFps} | bitrate=${lastBitrate} | speed=${lastSpeed}`);
  console.log(`• Warnings FFmpeg          : ${warnings.length}`);
  if (warnings.length > 0) {
    console.log("  Exemples warnings:", warnings.slice(0, 5));
  }
  console.log("==========================================================\n");

  if (videoPackets < 30) {
    throw new Error(`Trop peu de paquets vidéo reçus (${videoPackets}).`);
  }
  if (zeroDurationVideo > 0) {
    throw new Error(`CRITIQUE: ${zeroDurationVideo} paquets vidéo ont duration <= 0 (frametime=0ms casse les timestamps RTP WebRTC) !`);
  }
  if (config.stream.videoCodec === "H264" && (spsChecked < 1 || idrCount < 1)) {
    throw new Error(`SPS/IDR manquants (SPS=${spsChecked}, IDR=${idrCount}).`);
  }

  console.log("✅ TOUS LES TESTS DU PIPELINE SONT PASSÉS !");
}

runPipelineTest().catch((err) => {
  console.error("❌ ÉCHEC DU TEST :", err);
  process.exit(1);
});

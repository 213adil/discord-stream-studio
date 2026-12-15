import { PassThrough, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { demux } from "@dank074/discord-video-stream";
import {
  H264Helpers,
  H264NalUnitTypes,
  splitNalu,
} from "../../../node_modules/@dank074/discord-video-stream/dist/client/processing/AnnexBHelper.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("SmoothStream");
const IS_WIN = process.platform === "win32";
// Sous Windows, setTimeout/delay a une granularité OS de 15.625 ms (overshoot moyen ~+7-8 ms).
// On compense cette granularité pour maintenir 30.0 / 50.0 / 60.0 fps exacts SANS ralenti ni busy-spin CPU.
const WIN_TIMER_SLACK_MS = IS_WIN ? 7 : 1;

const VIDEO_CODEC_MAP = {
  27: "H264", // AV_CODEC_ID_H264
  173: "H265", // AV_CODEC_ID_HEVC
  139: "VP8", // AV_CODEC_ID_VP8
  167: "VP9", // AV_CODEC_ID_VP9
  226: "AV1", // AV_CODEC_ID_AV1
};

function hasH264Idr(buf) {
  try {
    for (const nalu of splitNalu(buf)) {
      if (H264Helpers.getUnitType(nalu) === H264NalUnitTypes.CodedSliceIdr) {
        return true;
      }
    }
  } catch {
    // ignore malformed slice
  }
  return false;
}

/**
 * Horloge monotone partagée entre la piste Audio et la piste Vidéo :
 * - Garantit que l'audio et la vidéo restent verrouillés sur la MÊME base temporelle
 * - Ne réinitialise l'ancre que sur une vraie coupure amont (> 1.2s) ou saut PTS (> 1.5s),
 *   jamais sur un micro-hoquet Windows de 150ms (ce qui causait du ralenti permanent !).
 */
export class SharedPlaybackClock {
  constructor() {
    this.startWallMs = undefined;
    this.startPtsMs = undefined;
  }

  ensureAnchored(wallMs, ptsMs) {
    if (this.startWallMs === undefined || this.startPtsMs === undefined) {
      this.startWallMs = wallMs;
      this.startPtsMs = ptsMs;
    }
  }

  reanchor(wallMs, ptsMs) {
    this.startWallMs = wallMs;
    this.startPtsMs = ptsMs;
  }

  reset() {
    this.startWallMs = undefined;
    this.startPtsMs = undefined;
  }
}

/**
 * Flux d'envoi WebRTC lissé, basse latence et immunisé contre le ralenti Windows :
 * - Tampon serré (highWaterMark: 16 paquets ; LibavDemuxer tamponne déjà 128 paquets en amont)
 * - Horloge partagée A/V (`SharedPlaybackClock`) -> zéro désynchro et zéro dérive en ralenti
 * - Compensation du quantum timer 15.6 ms de Windows (error-feedback sans busy-spin CPU)
 * - Rattrapage doux post-micro-coupure (~1.25x max) sans jamais inonder le jitter buffer Discord
 */
export class SmoothMediaWritable extends Writable {
  /**
   * @param {{
   *   type: "video"|"audio",
   *   sendFn: (buf: Buffer, frametimeMs: number) => void,
   *   onKeyframe?: (buf: Buffer) => void,
   *   waitForIdr?: boolean,
   *   clock?: SharedPlaybackClock,
   *   highWaterMark?: number,
   * }} opts
   */
  constructor({
    type,
    sendFn,
    onKeyframe = null,
    waitForIdr = false,
    clock = null,
    highWaterMark = 16,
  }) {
    super({ objectMode: true, highWaterMark });
    this.mediaType = type;
    this._sendFn = sendFn;
    this._onKeyframe = onKeyframe;
    this._waitForIdr = Boolean(waitForIdr);
    this._seenIdr = !this._waitForIdr;
    this._firstIdrPtsMs = undefined;
    this._gateStream = null;
    this._gateCreatedAt = performance.now();

    this._clock = clock || new SharedPlaybackClock();
    this._pts = undefined;
    this._lastFramePtsMs = undefined;
    this._syncStream = null;
    this._syncToleranceMs = 35;
    this._majorStallThresholdMs = 1200;
    this._majorPtsJumpMs = 1500;
    this._lastSendWallAt = 0;
    this._consecutiveFastFrames = 0;
  }

  get pts() {
    return this._pts;
  }

  get seenIdr() {
    return this._seenIdr;
  }

  get firstIdrPtsMs() {
    return this._firstIdrPtsMs;
  }

  set gateStream(stream) {
    this._gateStream = stream;
    this._gateCreatedAt = performance.now();
  }

  set syncStream(stream) {
    this._syncStream = stream;
  }

  get ptsDelta() {
    if (this._pts !== undefined && this._syncStream?.pts !== undefined) {
      return this._pts - this._syncStream.pts;
    }
    return undefined;
  }

  resetClock() {
    this._clock.reset();
  }

  async _write(frame, _enc, callback) {
    try {
      const { data, pts, duration, timeBase } = frame;
      if (!data) {
        frame.free?.();
        callback();
        return;
      }

      const buf = Buffer.from(data);
      const rawFrametime = (Number(duration) / timeBase.den) * timeBase.num * 1000;
      const frametime =
        Number.isFinite(rawFrametime) && rawFrametime > 0
          ? rawFrametime
          : this.mediaType === "audio"
            ? 20
            : 33.333;
      const rawPtsMs = (Number(pts) / timeBase.den) * timeBase.num * 1000;
      let framePtsMs = Number.isFinite(rawPtsMs)
        ? rawPtsMs
        : (this._lastFramePtsMs ?? 0) + frametime;
      // Garde-fou anti-discontinuité HLS/MPEG-TS : si un muxer clamp les DTS (+0.02ms) ou recule,
      // on garantit une progression PTS monotone d'au moins 50% de frametime pour interdire aFps=350 / vFps=0.4 !
      if (this._lastFramePtsMs !== undefined && framePtsMs < this._lastFramePtsMs + frametime * 0.5) {
        framePtsMs = this._lastFramePtsMs + frametime;
      }
      frame.free?.();

      // Aligne le tout premier paquet vidéo sur une keyframe IDR propre (zéro macroblocs au démarrage)
      if (this.mediaType === "video") {
        const isIdr = hasH264Idr(buf);
        if (isIdr && this._onKeyframe) {
          this._onKeyframe(buf);
        }
        if (!this._seenIdr) {
          if (isIdr) {
            this._seenIdr = true;
            this._firstIdrPtsMs = framePtsMs;
          } else {
            callback();
            return;
          }
        }
      }

      // Synchronisation de démarrage A/V : l'audio attend brièvement le 1er IDR vidéo (max 1.5s)
      // et ignore les paquets antérieurs à l'IDR pour démarrer image + son à la milliseconde près !
      if (this.mediaType === "audio" && this._gateStream && !this._gateStream.writableEnded) {
        if (!this._gateStream.seenIdr) {
          if (performance.now() - this._gateCreatedAt < 1500) {
            callback();
            return;
          }
        } else if (
          this._gateStream.firstIdrPtsMs !== undefined &&
          this._pts === undefined &&
          framePtsMs < this._gateStream.firstIdrPtsMs - 40 &&
          this._gateStream.firstIdrPtsMs - framePtsMs <= 1500
        ) {
          callback();
          return;
        }
      }

      const nowBeforeSend = performance.now();

      // Recalage d'horloge UNIQUEMENT en cas de vraie coupure amont (> 1.2s) ou saut PTS brutal (> 1.5s)
      const wallGap = this._lastSendWallAt > 0 ? nowBeforeSend - this._lastSendWallAt : 0;
      const ptsJump =
        this._lastFramePtsMs !== undefined
          ? Math.abs(framePtsMs - this._lastFramePtsMs - frametime)
          : 0;

      if (wallGap > this._majorStallThresholdMs || ptsJump > this._majorPtsJumpMs) {
        this._clock.reanchor(nowBeforeSend, framePtsMs);
        this._consecutiveFastFrames = 0;
      } else {
        this._clock.ensureAnchored(nowBeforeSend, framePtsMs);
      }

      this._sendFn(buf, frametime);
      const nowAfterSend = performance.now();
      this._lastSendWallAt = nowAfterSend;
      this._lastFramePtsMs = framePtsMs;
      this._pts = framePtsMs;

      // Échéance absolue de la frame suivante sur l'horloge monotone partagée (zéro dérive cumulée !)
      const targetWallMs =
        this._clock.startWallMs + (framePtsMs - this._clock.startPtsMs) + frametime;
      let remainingMs = targetWallMs - nowAfterSend;

      // Protection A/V douce : si la vidéo prend de l'avance sur l'audio (35 ms .. 500 ms),
      // on attend que l'audio recolle. Au-delà de 500 ms (piste audio désynchronisée), on ne gèle JAMAIS la vidéo !
      if (this.mediaType === "video" && this._syncStream && !this._syncStream.writableEnded) {
        const delta = this.ptsDelta;
        if (delta !== undefined && delta > this._syncToleranceMs && delta <= 500) {
          const holdMs = Math.min(frametime, delta - this._syncToleranceMs);
          remainingMs = remainingMs > 0 ? remainingMs + holdMs : holdMs;
        }
      }

      if (remainingMs < -650) {
        // Retard cumulé important (> 650ms) : ré-ancre proprement l'horloge partagée
        // au lieu d'accélérer brusquement l'image et le son (zéro effet mini-accélération)
        this._clock.reanchor(nowAfterSend, framePtsMs + frametime);
        this._consecutiveFastFrames = 0;
        remainingMs = frametime;
      }

      if (remainingMs <= 0) {
        if (IS_WIN) {
          // Sous Windows (timer OS 15.6ms) : laisse passer jusqu'à 2 frames sans sleep pour
          // absorber le quantum, puis cadence le rattrapage avec 1 tick OS (~15.6ms).
          this._consecutiveFastFrames += 1;
          if (this._consecutiveFastFrames > 2 && remainingMs < -frametime) {
            this._consecutiveFastFrames = 0;
            await delay(1);
          }
        } else {
          // Sous Linux (timer précis 1ms) : plafonne strictement le rattrapage à ~1.15x
          // pour éviter toute rafale / mini-accélération audible ou visible (ex. 68 fps / 57 aFps).
          this._consecutiveFastFrames += 1;
          if (this._consecutiveFastFrames > 1) {
            const pacedCatchupMs = Math.max(1, Math.floor(frametime * 0.85));
            await delay(pacedCatchupMs);
          }
        }
      } else {
        this._consecutiveFastFrames = 0;
        // Compensation Windows : on ne dort que si remainingMs >= WIN_TIMER_SLACK_MS + 1,
        // en soustrayant le dépassement moyen du timer OS (7ms) : l'erreur résiduelle est
        // automatiquement absorbée à la frame suivante via targetWallMs absolu !
        if (remainingMs >= WIN_TIMER_SLACK_MS + 1) {
          const sleepMs = Math.max(1, Math.floor(remainingMs - WIN_TIMER_SLACK_MS));
          await delay(sleepMs);
        }
      }

      callback();
    } catch (err) {
      try {
        frame?.free?.();
      } catch {
        // ignore
      }
      callback(err);
    }
  }
}

/**
 * Vide les paquets accumulés dans vPipe/aPipe pendant le handshake WebRTC (burst initial Xtream)
 * pour démarrer au plus près du direct sur la dernière keyframe IDR propre !
 */
export function flushStaleLiveBurst(videoPipe, audioPipe, { codecName = "H264", minQueuedVideo = 18 } = {}) {
  if (!videoPipe || typeof videoPipe.read !== "function") return { droppedVideo: 0, droppedAudio: 0 };
  const queued = videoPipe.readableLength || 0;
  if (queued < minQueuedVideo) return { droppedVideo: 0, droppedAudio: 0 };

  const bufferedVideo = [];
  let pkt;
  while ((pkt = videoPipe.read()) !== null) {
    bufferedVideo.push(pkt);
  }
  if (bufferedVideo.length === 0) return { droppedVideo: 0, droppedAudio: 0 };

  // Trouve le dernier IDR (ou les 6 dernières frames si VP8)
  let keepFromIdx = -1;
  if (codecName === "H264") {
    for (let i = bufferedVideo.length - 1; i >= 0; i--) {
      if (bufferedVideo[i]?.data && hasH264Idr(Buffer.from(bufferedVideo[i].data))) {
        keepFromIdx = i;
        break;
      }
    }
  } else {
    keepFromIdx = Math.max(0, bufferedVideo.length - 6);
  }

  // Si aucun IDR trouvé dans le burst, on remet tout en place sans rien jeter
  if (keepFromIdx <= 0) {
    for (let i = bufferedVideo.length - 1; i >= 0; i--) {
      videoPipe.unshift(bufferedVideo[i]);
    }
    return { droppedVideo: 0, droppedAudio: 0 };
  }

  let droppedVideo = 0;
  for (let i = 0; i < keepFromIdx; i++) {
    try {
      bufferedVideo[i]?.free?.();
    } catch {
      // ignore
    }
    droppedVideo += 1;
  }

  const keptVideo = bufferedVideo.slice(keepFromIdx);
  const anchorPkt = keptVideo[0];
  const anchorPtsMs =
    anchorPkt?.timeBase?.den > 0
      ? (Number(anchorPkt.pts) / anchorPkt.timeBase.den) * anchorPkt.timeBase.num * 1000
      : null;

  for (let i = keptVideo.length - 1; i >= 0; i--) {
    videoPipe.unshift(keptVideo[i]);
  }

  // Aligne aussi la file audio en jetant les paquets antérieurs à l'IDR retenu
  let droppedAudio = 0;
  if (audioPipe && typeof audioPipe.read === "function" && Number.isFinite(anchorPtsMs)) {
    const bufferedAudio = [];
    let apkt;
    while ((apkt = audioPipe.read()) !== null) {
      bufferedAudio.push(apkt);
    }
    const keptAudio = [];
    for (const a of bufferedAudio) {
      const aPtsMs =
        a?.timeBase?.den > 0
          ? (Number(a.pts) / a.timeBase.den) * a.timeBase.num * 1000
          : anchorPtsMs;
      if (aPtsMs < anchorPtsMs - 40) {
        try {
          a?.free?.();
        } catch {
          // ignore
        }
        droppedAudio += 1;
      } else {
        keptAudio.push(a);
      }
    }
    for (let i = keptAudio.length - 1; i >= 0; i--) {
      audioPipe.unshift(keptAudio[i]);
    }
  }

  return { droppedVideo, droppedAudio };
}

/**
 * Retourne la connexion WebRTC Go Live déjà ouverte si elle est saine et compatible
 * avec le codec demandé (évite de couper le Go Live lors d'une pause ou d'un zapping !).
 */
export function getReusableGoLiveConn(streamer, desiredCodec = "H264") {
  const streamConn = streamer?.voiceConnection?.streamConnection;
  if (!streamConn || streamConn._closed) return null;
  const conn = streamConn.webRtcConn;
  if (!conn || !conn.ready) return null;
  const normalizedDesired = String(desiredCodec || "H264").toUpperCase();
  if (conn._videoPacketizer && conn._videoCodec && conn._videoCodec !== normalizedDesired) {
    return null;
  }
  return conn;
}

/**
 * Diffuse un flux NUT FFmpeg vers Discord Go Live avec :
 * 1. Réutilisation transparente du Go Live existant (zéro coupure sur pause/zapping) OU
 *    ouverture WebRTC (`createStream`) EN PARALLÈLE du `demux()` (gagne 2-4s au démarrage !)
 * 2. Instrumentation PacingHandler AVANT `setPacketizer()` (0 frame envoyée sans le Windows timer-fix !)
 * 3. Continuité SRTP/RTP stricte (ne réinitialise jamais un packetizer déjà actif sur le même codec)
 * 4. Tampon serré (512 Ko Live / 1 Mo VOD) + purge du burst initial Xtream jusqu'au dernier IDR
 * 5. Horloge partagée A/V + pacing compensé Windows (30/50/60 fps exacts, zéro ralenti, zéro burst)
 */
export async function runSmoothGoLiveStream(
  rawInputStream,
  streamer,
  {
    width,
    height,
    frameRate,
    codecFallback = "H264",
    isLive = true,
    reuseExistingStream = false,
    keepStreamOnExit = false,
    shouldKeepStreamOnExit = null,
    onBeforeAttach = null,
    onKeyframe = null,
    onWebRtcConn = null,
    onReadyWaitDone = null,
  } = {},
  cancelSignal
) {
  cancelSignal?.throwIfAborted();
  if (!streamer.voiceConnection) {
    throw new Error("Bot is not connected to a voice channel");
  }

  const isKeepingStream = () =>
    typeof shouldKeepStreamOnExit === "function"
      ? Boolean(shouldKeepStreamOnExit())
      : Boolean(keepStreamOnExit);

  // Tampon modéré entre stdout FFmpeg et LibavDemuxer :
  // 512 Ko sur Live (~0.9s à 4.5 Mbps) : absorbe le jitter MPEG-TS sans créer 10-20s de latence !
  const bufferedInput = new PassThrough({
    highWaterMark: isLive ? 512 * 1024 : 1024 * 1024,
  });
  rawInputStream.pipe(bufferedInput);

  const stopInputPipe = () => {
    try {
      rawInputStream.unpipe(bufferedInput);
    } catch {
      // ignore
    }
    try {
      bufferedInput.destroy();
    } catch {
      // ignore
    }
  };

  // Coupe immédiatement le pipe d'entrée si annulé PENDANT demux() (évite tout blocage au zapping rapide)
  const onEarlyAbort = () => stopInputPipe();
  cancelSignal?.addEventListener("abort", onEarlyAbort, { once: true });

  // Réutilise le Go Live actif s'il est sain et du même codec, sinon ouvre en parallèle du demux()
  const reusableConn = reuseExistingStream ? getReusableGoLiveConn(streamer, codecFallback) : null;
  let reusedExisting = Boolean(reusableConn);

  let connPromise;
  if (reusableConn) {
    try {
      onWebRtcConn?.(reusableConn);
    } catch {
      // ignore
    }
    connPromise = Promise.resolve(reusableConn);
  } else {
    // S'il restait un streamConnection fermé ou d'un autre codec, on le ferme proprement avant createStream()
    if (streamer.voiceConnection.streamConnection && typeof streamer.stopStream === "function") {
      try {
        streamer.stopStream();
      } catch {
        // ignore
      }
    }
    connPromise = streamer.createStream().then((c) => {
      try {
        onWebRtcConn?.(c);
      } catch {
        // ignore
      }
      return c;
    });
  }

  let demuxResult;
  let conn;
  try {
    [demuxResult, conn] = await Promise.all([
      demux(bufferedInput, { format: "nut" }),
      connPromise,
    ]);
  } catch (err) {
    cancelSignal?.removeEventListener("abort", onEarlyAbort);
    stopInputPipe();
    if (!isKeepingStream()) {
      try {
        streamer.stopStream();
      } catch {
        // ignore
      }
    }
    throw err;
  }

  cancelSignal?.removeEventListener("abort", onEarlyAbort);

  const { video, audio } = demuxResult;
  if (cancelSignal?.aborted) {
    if (!isKeepingStream()) {
      try {
        streamer.stopStream();
      } catch {
        // ignore
      }
    }
    stopInputPipe();
    throw cancelSignal.reason || new Error("Aborted");
  }
  if (!video) {
    if (!isKeepingStream()) {
      try {
        streamer.stopStream();
      } catch {
        // ignore
      }
    }
    stopInputPipe();
    throw new Error("No video stream in media");
  }

  // Stoppe proprement une éventuelle carte de transition qui tournait sur le même conn
  // juste AVANT d'y attacher le nouveau flux (zéro entrelacement de paquets !)
  if (typeof onBeforeAttach === "function") {
    await onBeforeAttach();
  }
  if (cancelSignal?.aborted) {
    if (!isKeepingStream()) {
      try {
        streamer.stopStream();
      } catch {
        // ignore
      }
    }
    stopInputPipe();
    throw cancelSignal.reason || new Error("Aborted");
  }

  // Si la connexion réutilisée s'est fermée pendant demux(), on recrée un Go Live sain automatiquement
  if (reusedExisting && (!conn.ready || conn.mediaConnection?._closed)) {
    reusedExisting = false;
    try {
      streamer.stopStream();
    } catch {
      // ignore
    }
    conn = await streamer.createStream();
  }

  const codecName = VIDEO_CODEC_MAP[video.codec] || codecFallback;
  onWebRtcConn?.(conn);

  // CRITIQUE SRTP : ne JAMAIS recréer le packetizer sur un Go Live réutilisé avec le même codec,
  // sinon sequenceNumber/timestamp retombent à 0 et la protection anti-replay SRTP gèle les viewers !
  const needsPacketizerInit =
    !reusedExisting ||
    !conn._videoPacketizer ||
    !conn._audioPacketizer ||
    conn._videoCodec !== codecName;
  if (needsPacketizerInit) {
    conn.setPacketizer(codecName);
  }

  conn.mediaConnection.setSpeaking(true);
  conn.mediaConnection.setVideoAttributes(true, {
    width: Math.round(width || video.width || 1920),
    height: Math.round(height || video.height || 1080),
    fps: Math.round(frameRate || video.framerate_num / Math.max(1, video.framerate_den) || 30),
  });

  // Attend que WebRTC soit "connected" AVANT de consommer les paquets (0 frame perdue au démarrage)
  const readyStart = Date.now();
  const readyDeadline = readyStart + 6000;
  while (!conn.ready && Date.now() < readyDeadline) {
    if (cancelSignal?.aborted) {
      if (!isKeepingStream()) {
        try {
          streamer.stopStream();
        } catch {
          // ignore
        }
      }
      stopInputPipe();
      throw cancelSignal.reason || new Error("Aborted");
    }
    await delay(25);
  }

  // Petit pré-tampon anti-jitter (250ms max sur Live, raccourci à 100ms sur Go Live réutilisé)
  const waitedMs = Date.now() - readyStart;
  const targetPrebufferMs = reusedExisting ? 100 : 250;
  if (isLive && waitedMs < targetPrebufferMs && !cancelSignal?.aborted) {
    await delay(targetPrebufferMs - waitedMs);
  }

  // Sur Live, purge un éventuel burst initial accumulé pendant le handshake WebRTC pour coller au direct !
  if (isLive) {
    const flushed = flushStaleLiveBurst(video.stream, audio?.stream, {
      codecName,
      minQueuedVideo: 18,
    });
    if (flushed.droppedVideo > 0) {
      logger.info(
        `Burst initial Live purgé (-${flushed.droppedVideo}v / -${flushed.droppedAudio}a frames) -> latence minimale sur IDR.`
      );
    }
  }

  if (onReadyWaitDone) {
    onReadyWaitDone({ waitedMs: Date.now() - readyStart, ready: conn.ready, reusedExisting });
  }
  logger.debug(
    `WebRTC prêt en ${Date.now() - readyStart}ms (ready=${conn.ready}, reused=${reusedExisting}, tampon=${Math.round(bufferedInput.readableLength / 1024)} Ko).`
  );

  // Horloge monotone partagée entre Audio et Vidéo (zéro désynchro & zéro ralenti)
  const sharedClock = new SharedPlaybackClock();

  const vStream = new SmoothMediaWritable({
    type: "video",
    waitForIdr: codecName === "H264",
    onKeyframe,
    clock: sharedClock,
    highWaterMark: 16,
    sendFn: (frame, ft) => conn.sendVideoFrame(frame, ft),
  });

  let aStream = null;
  if (audio) {
    aStream = new SmoothMediaWritable({
      type: "audio",
      clock: sharedClock,
      highWaterMark: 24,
      sendFn: (frame, ft) => conn.sendAudioFrame(frame, ft),
    });
    vStream.syncStream = aStream;
    if (codecName === "H264") {
      aStream.gateStream = vStream;
    }
    audio.stream.pipe(aStream);
  }
  video.stream.pipe(vStream);

  return new Promise((resolve, reject) => {
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        video.stream.unpipe(vStream);
        vStream.destroy();
      } catch {
        // ignore
      }
      if (audio && aStream) {
        try {
          audio.stream.unpipe(aStream);
          aStream.destroy();
        } catch {
          // ignore
        }
      }
      stopInputPipe();
      if (!isKeepingStream()) {
        try {
          streamer.stopStream();
        } catch {
          // ignore
        }
        try {
          conn.mediaConnection.setSpeaking(false);
          conn.mediaConnection.setVideoAttributes(false);
        } catch {
          // ignore
        }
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

    vStream.once("finish", () => {
      if (cancelSignal?.aborted) return;
      cleanup();
      resolve();
    });

    vStream.once("error", (err) => {
      if (cancelSignal?.aborted) return;
      cleanup();
      reject(err);
    });
  });
}

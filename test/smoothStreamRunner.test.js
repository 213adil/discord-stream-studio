import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  SharedPlaybackClock,
  SmoothMediaWritable,
  flushStaleLiveBurst,
  getReusableGoLiveConn,
} from "../src/services/stream/smoothStreamRunner.js";
import { StreamManager, buildFfmpegArgs } from "../src/services/streamManager.js";

const IDR_NALU = Buffer.from([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e,
  0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
  0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
]);
const P_FRAME_NALU = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x03, 0x04]);

describe("SmoothStreamRunner — Anti-freeze, anti-ralenti & basse latence", () => {
  it("maintient 30.0 vFps et 50.0 aFps sans ralenti même après un micro-creux IPTV de 180 ms sur Windows", async () => {
    const sharedClock = new SharedPlaybackClock();
    let vSent = 0;
    let aSent = 0;
    let maxAvDrift = 0;

    const vWriter = new SmoothMediaWritable({
      type: "video",
      waitForIdr: false,
      clock: sharedClock,
      sendFn: () => {
        vSent += 1;
      },
    });
    const aWriter = new SmoothMediaWritable({
      type: "audio",
      clock: sharedClock,
      sendFn: () => {
        aSent += 1;
      },
    });
    vWriter.syncStream = aWriter;

    const t0 = performance.now();
    let stallPromise = null;
    const triggerSharedStall = () => {
      if (!stallPromise) stallPromise = delay(180);
      return stallPromise;
    };

    const pushVideo = async () => {
      for (let i = 0; i < 90; i++) {
        // 3.0s @ 30fps
        if (i === 45) await triggerSharedStall();
        await new Promise((res, rej) =>
          vWriter.write(
            {
              data: P_FRAME_NALU,
              pts: BigInt(Math.round((i * 1000) / 30)),
              duration: BigInt(33),
              timeBase: { num: 1, den: 1000 },
              free() {},
            },
            (err) => (err ? rej(err) : res())
          )
        );
        // Mesure le drift A/V en régime établi (hors instant précis du stall)
        if (i >= 5 && i !== 45 && vWriter.ptsDelta !== undefined) {
          maxAvDrift = Math.max(maxAvDrift, Math.abs(vWriter.ptsDelta));
        }
      }
      vWriter.end();
    };

    const pushAudio = async () => {
      for (let i = 0; i < 150; i++) {
        // 3.0s @ 50fps
        if (i === 75) await triggerSharedStall();
        await new Promise((res, rej) =>
          aWriter.write(
            {
              data: Buffer.alloc(40),
              pts: BigInt(i * 20),
              duration: BigInt(20),
              timeBase: { num: 1, den: 1000 },
              free() {},
            },
            (err) => (err ? rej(err) : res())
          )
        );
      }
      aWriter.end();
    };

    await Promise.all([pushVideo(), pushAudio()]);
    const wallSec = (performance.now() - t0) / 1000;
    const effVFps = vSent / wallSec;
    const effAFps = aSent / wallSec;

    assert.equal(vSent, 90);
    assert.equal(aSent, 150);
    // Doit rester dans [27.5, 32.5] fps et [46.5, 53.5] aFps (tolère la charge CPU CI tout en bloquant tout ralenti ~21 fps ou rafale)
    assert.ok(effVFps >= 27.5 && effVFps <= 32.5, `vFps hors plage (ralenti/burst): ${effVFps.toFixed(2)}`);
    assert.ok(effAFps >= 46.5 && effAFps <= 53.5, `aFps hors plage (ralenti/burst): ${effAFps.toFixed(2)}`);
    assert.ok(maxAvDrift < 150, `Drift A/V trop élevé: ${maxAvDrift.toFixed(1)}ms`);
  });

  it("flushStaleLiveBurst purge un burst initial IPTV jusqu'au dernier IDR et aligne les paquets audio", () => {
    const vPipe = new PassThrough({ objectMode: true, highWaterMark: 128 });
    const aPipe = new PassThrough({ objectMode: true, highWaterMark: 128 });

    // Simule 60 frames vidéo (2.0s de burst Xtream) avec un IDR à 0 et un IDR à 40
    for (let i = 0; i < 60; i++) {
      vPipe.write({
        data: i === 0 || i === 40 ? IDR_NALU : P_FRAME_NALU,
        pts: BigInt(Math.round((i * 1000) / 30)),
        duration: BigInt(33),
        timeBase: { num: 1, den: 1000 },
        free() {},
      });
    }
    // Simule 100 paquets audio (2.0s @ 50Hz)
    for (let i = 0; i < 100; i++) {
      aPipe.write({
        data: Buffer.alloc(40),
        pts: BigInt(i * 20),
        duration: BigInt(20),
        timeBase: { num: 1, den: 1000 },
        free() {},
      });
    }

    const res = flushStaleLiveBurst(vPipe, aPipe, { codecName: "H264", minQueuedVideo: 18 });
    assert.equal(res.droppedVideo, 40, "Doit sauter directement au dernier IDR (index 40)");
    assert.ok(res.droppedAudio >= 60 && res.droppedAudio <= 66, `Audio doit s'aligner sur l'IDR (dropped=${res.droppedAudio})`);

    const firstKeptVideo = vPipe.read();
    assert.equal(Number(firstKeptVideo.pts), Math.round((40 * 1000) / 30));
  });

  it("buildFfmpegArgs configure NVENC en mode ULL CBR strict avec VBV serré anti-pics IDR", () => {
    const args = buildFfmpegArgs(
      { name: "CANAL+ FOOT", url: "http://iptv.example.com/live/1.ts", type: "live", headers: {} },
      { resolution: "1080p", width: 1920, height: 1080, fps: 30, bitrateVideo: 4500 },
      { videoCodec: "H264", videoEncoder: "nvenc", x264Preset: "superfast", audioBitrate: 192 },
      { userAgent: "TestAgent" }
    );
    assert.ok(args.includes("h264_nvenc"));
    assert.equal(args[args.indexOf("-tune") + 1], "ull");
    assert.equal(args[args.indexOf("-rc-lookahead") + 1], "0");
    assert.equal(args[args.indexOf("-strict_gop") + 1], "1");
    assert.equal(args[args.indexOf("-bufsize") + 1], "630k");
    assert.match(args[args.indexOf("-af") + 1], /first_pts=0,asetpts=N\/SR\/TB/);

    // 1080p60 Gaming (6500k) : VBV plafonné à 850k, sans yadif inutile sur Twitch progressif
    const args60 = buildFfmpegArgs(
      { name: "Twitch 60fps", url: "https://cdn.example.com/live.m3u8", type: "twitch", provider: "twitch", headers: {} },
      { resolution: "1080p", width: 1920, height: 1080, fps: 60, bitrateVideo: 6500 },
      { videoCodec: "H264", videoEncoder: "nvenc", x264Preset: "superfast", audioBitrate: 192 },
      { userAgent: "TestAgent" }
    );
    assert.equal(args60[args60.indexOf("-bufsize") + 1], "850k");
    assert.equal(args60[args60.indexOf("-vf") + 1].includes("yadif"), false, "Pas de yadif sur Twitch progressif");
    assert.equal(args60.includes("-reconnect_at_eof"), false, "Pas de reconnect_at_eof sur Twitch HLS");

    // Live TV broadcast garde yadif et -reconnect_at_eof
    assert.ok(args[args.indexOf("-vf") + 1].includes("yadif"), "yadif conservé sur Live TV IPTV");

    // VOD fini : pas de -reconnect_at_eof ni yadif
    const argsVod = buildFfmpegArgs(
      { name: "Film 1080p", url: "http://cdn.example.com/movie.mp4", type: "vod", headers: {} },
      { resolution: "1080p", width: 1920, height: 1080, fps: 30, bitrateVideo: 4500 },
      { videoCodec: "H264", videoEncoder: "nvenc", x264Preset: "superfast", audioBitrate: 192 },
      { userAgent: "TestAgent" }
    );
    assert.equal(argsVod.includes("-reconnect_at_eof"), false, "Pas de reconnect_at_eof sur VOD fini");
    assert.equal(argsVod[argsVod.indexOf("-vf") + 1].includes("yadif"), false, "Pas de yadif sur VOD progressif");
  });

  it("résiste aux DTS non-monotones (discontinuité HLS Twitch +0.02ms) sans rafale aFps=350 ni gel vidéo", async () => {
    const sharedClock = new SharedPlaybackClock();
    let vSent = 0;
    let aSent = 0;
    const vWriter = new SmoothMediaWritable({
      type: "video",
      waitForIdr: false,
      clock: sharedClock,
      sendFn: () => { vSent += 1; },
    });
    const aWriter = new SmoothMediaWritable({
      type: "audio",
      clock: sharedClock,
      sendFn: () => { aSent += 1; },
    });
    vWriter.syncStream = aWriter;

    const t0 = performance.now();
    // 1.5s de vidéo 30fps + 1.5s d'audio 50fps dont 40 paquets consécutifs ont un DTS figé (+1/48000s = +0.02ms)
    const pushV = async () => {
      for (let i = 0; i < 45; i++) {
        await new Promise((res, rej) =>
          vWriter.write(
            { data: P_FRAME_NALU, pts: BigInt(Math.round((i * 1000) / 30)), duration: BigInt(33), timeBase: { num: 1, den: 1000 }, free() {} },
            (err) => (err ? rej(err) : res())
          )
        );
      }
      vWriter.end();
    };
    const pushA = async () => {
      for (let i = 0; i < 75; i++) {
        // À partir du paquet 20, simule exactement le bug NUT "7811618, 7811619, 7811620..." (+1/48000s)
        const rawPts = i < 20 ? BigInt(i * 960) : BigInt(19 * 960 + (i - 19));
        await new Promise((res, rej) =>
          aWriter.write(
            { data: Buffer.alloc(40), pts: rawPts, duration: BigInt(960), timeBase: { num: 1, den: 48000 }, free() {} },
            (err) => (err ? rej(err) : res())
          )
        );
      }
      aWriter.end();
    };

    await Promise.all([pushV(), pushA()]);
    const wallSec = (performance.now() - t0) / 1000;
    const effVFps = vSent / wallSec;
    const effAFps = aSent / wallSec;
    assert.ok(effVFps >= 27.5 && effVFps <= 32.5, `vFps anormal après DTS non-monotone: ${effVFps.toFixed(1)}`);
    assert.ok(effAFps >= 46.5 && effAFps <= 53.5, `aFps rafale après DTS non-monotone: ${effAFps.toFixed(1)}`);
  });

  it("getReusableGoLiveConn réutilise un Go Live sain du même codec et rejette un codec différent ou fermé", () => {
    const mockConn = { ready: true, _videoPacketizer: {}, _videoCodec: "H264" };
    const healthyStreamer = {
      voiceConnection: { streamConnection: { _closed: false, webRtcConn: mockConn } },
    };
    assert.equal(getReusableGoLiveConn(healthyStreamer, "H264"), mockConn);
    assert.equal(getReusableGoLiveConn(healthyStreamer, "VP8"), null, "Doit refuser un changement de codec");

    const closedStreamer = {
      voiceConnection: { streamConnection: { _closed: true, webRtcConn: mockConn } },
    };
    assert.equal(getReusableGoLiveConn(closedStreamer, "H264"), null);

    const notReadyStreamer = {
      voiceConnection: { streamConnection: { _closed: false, webRtcConn: { ...mockConn, ready: false } } },
    };
    assert.equal(getReusableGoLiveConn(notReadyStreamer, "H264"), null);
  });

  it("buildFfmpegArgs Musique (Vidéo & Audio seul) applique -readrate sur l'entrée vidéo et transmet les headers HTTP", () => {
    const track = {
      id: "trk-1",
      type: "music",
      isMusic: true,
      isLive: false,
      name: "Daft Punk — Harder Better",
      url: "https://audio.example.com/stream.m4a",
      headers: {
        "User-Agent": "CustomUA",
        Referer: "https://music.youtube.com/",
      },
      musicMeta: { title: "Harder Better", artist: "Daft Punk", coverPath: null },
    };
    const quality = { resolution: "1080p", width: 1920, height: 1080, fps: 30, bitrateVideo: 4500 };
    const streamCfg = { videoCodec: "H264", videoEncoder: "nvenc", x264Preset: "superfast", audioBitrate: 192 };

    const visArgs = buildFfmpegArgs(track, quality, streamCfg, { userAgent: "DefaultUA" }, {
      seekSec: 42,
      audioOnly: false,
    });
    const readrateCount = visArgs.filter((a) => a === "-readrate").length;
    assert.equal(readrateCount, 2, "Les deux entrées (audio + carte/lavfi) doivent avoir -readrate pour éviter tout débordement de muxing au seek");
    assert.ok(visArgs.includes("-headers"), "Les headers Referer/Cookie doivent être transmis en mode Musique Vidéo");

    const audArgs = buildFfmpegArgs(track, quality, streamCfg, { userAgent: "DefaultUA" }, {
      seekSec: 42,
      audioOnly: true,
    });
    assert.ok(audArgs.includes("-vn"));
    assert.ok(audArgs.includes("-headers"), "Les headers Referer/Cookie doivent être transmis en mode Musique Audio seul");
    assert.equal(audArgs[audArgs.indexOf("-ss") + 1], "42");
  });

  it("StreamManager conserve le Go Live sur pause/zapping et gère proprement la bascule Musique Vidéo <-> Audio seul", async () => {
    const fakeClient = { on() {}, ws: { broadcast() {} }, user: { id: "bot-1" } };
    const mockConfig = {
      stream: {
        ffmpegPath: "ffmpeg",
        defaultQuality: { resolution: "1080p", width: 1920, height: 1080, fps: 30, bitrateVideo: 4500 },
        videoCodec: "H264",
        videoEncoder: "software",
        x264Preset: "ultrafast",
        audioBitrate: 192,
        maxAutoRetries: 2,
        retryDelayMs: 500,
        stopLeavesVoice: false,
        viewerBufferMs: 150,
      },
      iptv: { userAgent: "TestAgent" },
    };

    const sm = new StreamManager(fakeClient, mockConfig);
    let stopStreamCalls = 0;
    let launchCalls = [];
    let transitionCalls = [];
    let intermissionCalls = 0;

    const fakeRtcConn = { ready: true, _videoPacketizer: {}, _audioPacketizer: {}, _videoCodec: "H264" };
    sm.streamer = {
      voiceConnection: {
        streamConnection: { _closed: false, webRtcConn: fakeRtcConn },
        webRtcConn: { ready: true },
        daveReady: true,
      },
      stopStream() {
        stopStreamCalls += 1;
        this.voiceConnection.streamConnection = undefined;
      },
      joinVoice: async () => {},
      leaveVoice() {},
    };
    sm.voiceState = { guildId: "g1", guildName: "G1", channelId: "c1", channelName: "Salon" };
    sm._startTransitionCard = async (ch, opts) => {
      transitionCalls.push({ name: ch?.name, msg: opts?.customMessage || "" });
    };
    sm._launchIntermissionPipeline = async () => {
      intermissionCalls += 1;
      sm.state.intermissionActive = true;
    };
    sm._launchStreamPipeline = async (ch) => {
      const isAudioOnly = sm._isChannelAudioOnly(ch);
      sm.state.status = "running";
      sm.state.channel = ch;
      sm.state.audioOnly = isAudioOnly;
      if (!isAudioOnly) {
        sm.streamer.voiceConnection.streamConnection = { _closed: false, webRtcConn: fakeRtcConn };
      }
      launchCalls.push({ name: ch.name, audioOnly: isAudioOnly, seekOffsetSec: sm.state.playback.seekOffsetSec });
    };

    // 1. Zapping chaîne A -> chaîne B : Go Live conservé (0 appel stopStream) + carte de transition déclenchée
    sm.state.status = "running";
    sm.state.channel = { id: "ch1", type: "live", name: "TF1" };
    await sm.startChannel(
      { guild: { id: "g1", name: "G1" }, channel: { id: "c1", name: "Salon" } },
      { id: "ch2", type: "live", name: "M6", group: "TNT", url: "http://example.com/m6.ts" }
    );
    assert.equal(stopStreamCalls, 0, "Le Go Live ne doit PAS être coupé lors d'un changement de chaîne");
    assert.equal(transitionCalls.length, 1, "Une carte de transition doit être affichée au zapping");
    assert.equal(transitionCalls[0].name, "M6");

    // 2. Pause -> Entracte puis Resume : Go Live conservé (0 appel stopStream)
    await sm.pause();
    assert.equal(stopStreamCalls, 0, "La pause ne doit PAS couper le Go Live");
    assert.equal(intermissionCalls, 1, "La carte d'entracte doit prendre le relais sur le même Go Live");
    assert.equal(sm.state.status, "paused");

    await sm.resume();
    assert.equal(stopStreamCalls, 0, "La reprise ne doit PAS couper le Go Live");
    assert.equal(sm.state.status, "running");

    // 3. Musique AVEC vidéo -> bascule directe SANS vidéo (musicAudioOnly: false -> true)
    sm.musicAudioOnly = false;
    sm.state.channel = { id: "m1", type: "music", isMusic: true, name: "Track 1", url: "http://example.com/a.m4a" };
    sm.state.audioOnly = false;
    sm.state.playback = { ...sm.state.playback, isVod: true, positionSec: 95, durationSec: 100 };

    await sm.applyStreamSettings({ musicAudioOnly: true });
    assert.equal(stopStreamCalls, 1, "Le passage en Audio seul doit fermer proprement le Go Live");
    assert.equal(sm.state.audioOnly, true);
    assert.equal(launchCalls.at(-1).audioOnly, true);
    assert.equal(launchCalls.at(-1).seekOffsetSec, 95);

    // 4. Inverse : Musique SANS vidéo -> bascule directe AVEC vidéo (musicAudioOnly: true -> false)
    sm.state.playback.positionSec = 99; // Proche de la fin (100s) -> doit être borné à 97s (dur - 3)
    await sm.applyStreamSettings({ musicAudioOnly: false });
    assert.equal(sm.state.audioOnly, false);
    assert.equal(launchCalls.at(-1).audioOnly, false);
    assert.equal(launchCalls.at(-1).seekOffsetSec, 97, "seekOffsetSec doit être borné à durationSec - 3");

    // 5. Bascule pendant la pause (Musique Vidéo en pause -> Audio seul) : reste en pause sans relancer le son !
    const launchesBeforePauseToggle = launchCalls.length;
    await sm.pause();
    await sm.applyStreamSettings({ musicAudioOnly: true });
    assert.equal(sm.state.status, "paused", "Doit rester en pause lors d'un toggle audio/vidéo en pause");
    assert.equal(sm.state.audioOnly, true);
    assert.equal(launchCalls.length, launchesBeforePauseToggle, "Ne doit pas relancer la lecture pendant la pause");

    // 6. Arrêt explicite (!stop) : doit bien fermer le Go Live
    sm.streamer.voiceConnection.streamConnection = { _closed: false, webRtcConn: fakeRtcConn };
    const stopsBeforeExplicit = stopStreamCalls;
    await sm.stopStream();
    assert.equal(stopStreamCalls, stopsBeforeExplicit + 1, "Un arrêt explicite doit bien fermer le Go Live");
  });
});

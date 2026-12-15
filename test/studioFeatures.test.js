import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildIntermissionFilterGraph,
  buildIntermissionFfmpegArgs,
} from "../src/services/stream/intermissionCard.js";
import {
  buildRecorderFfmpegArgs,
  sanitizeRecordingBaseName,
  RecorderService,
} from "../src/services/recorderService.js";
import { cleanMediaTitleForLookup } from "../src/services/media/metadataProvider.js";
import { SmoothMediaWritable } from "../src/services/stream/smoothStreamRunner.js";
import { StateStore } from "../src/services/stateStore.js";

const MOCK_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
  stream: { ffmpegPath: "ffmpeg", videoCodec: "H264", videoEncoder: "libx264", x264Preset: "ultrafast", audioBitrate: 128 },
  iptv: { userAgent: "TestAgent" },
};

describe("Fonctionnalités Studio (Entracte, Recorder/Clip, Fiches, Quick Deck & Thèmes)", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-studio-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Entracte : buildIntermissionFilterGraph échappe les apostrophes et buildIntermissionFfmpegArgs génère un flux 5 FPS NUT", () => {
    const filters = buildIntermissionFilterGraph({
      title: "L'Attaque des Titans",
      nextUpTitle: "Épisode 2 : L'aube",
      positionSec: 600,
      durationSec: 1200,
      width: 1920,
      height: 1080,
    });
    const joined = filters.join(",");
    assert.ok(joined.includes("L\u2019Attaque"), "Apostrophe typographique attendue dans drawtext");
    assert.ok(joined.includes("50%"), "Pourcentage de progression VOD attendu");
    assert.ok(joined.includes("L\u2019aube"));

    const args = buildIntermissionFfmpegArgs("/tmp/pause.png", { width: 1920, height: 1080 }, MOCK_CONFIG.stream);
    assert.ok(args.includes("-loop"));
    assert.ok(args.includes("anullsrc=channel_layout=stereo:sample_rate=48000"));
    assert.ok(args.includes("nut"));
    assert.equal(args[args.indexOf("-r") + 1], "5");
    assert.match(args[args.indexOf("-af") + 1], /asetpts=N\/SR\/TB/);

    // Mode "transition" (zapping / changement de support sans couper le Go Live)
    const trFilters = buildIntermissionFilterGraph({
      mode: "transition",
      title: "L'Équipe Live",
      subtitle: "Changement vers IPTV Sport...",
      positionSec: 120,
      durationSec: 600,
      width: 1920,
      height: 1080,
    });
    const trJoined = trFilters.join(",");
    assert.ok(trJoined.includes("CHANGEMENT DE FLUX"), "Badge transition attendu");
    assert.ok(trJoined.includes("L\u2019Équipe Live"), "Apostrophe échappée sur carte de transition");
    assert.ok(trJoined.includes("0x38bdf8"), "Accent cyan attendu en mode transition");
    assert.equal(trJoined.includes("Position :"), false, "Pas de barre de position VOD en mode transition");
  });

  it("Recorder / Clip MP4 : remux -c:v copy, durée -t 30 et respect strict HLS sans -reconnect_at_eof", () => {
    assert.equal(sanitizeRecordingBaseName("FR | Canal+ Foot (FHD) !"), "FR_Canal_Foot_FHD");

    const hlsArgs = buildRecorderFfmpegArgs(
      { name: "ARTE", url: "https://cdn.example.com/master.m3u8", provider: "arte", headers: {} },
      "/tmp/clip.mp4",
      { durationSec: 30, iptvConfig: MOCK_CONFIG.iptv }
    );
    assert.equal(hlsArgs.includes("-reconnect_at_eof"), false, "Pas de -reconnect_at_eof sur HLS");
    assert.equal(hlsArgs[hlsArgs.indexOf("-t") + 1], "30");
    assert.equal(hlsArgs[hlsArgs.indexOf("-c:v") + 1], "copy");

    const tsArgs = buildRecorderFfmpegArgs(
      { name: "Canal TS", url: "http://iptv.example.com/live/123.ts", headers: {} },
      "/tmp/rec.mp4",
      { iptvConfig: MOCK_CONFIG.iptv }
    );
    assert.ok(tsArgs.includes("-reconnect_at_eof"));
  });

  it("RecorderService liste les fichiers et bloque les tentatives de path traversal", async () => {
    const rec = new RecorderService({ config: MOCK_CONFIG, outputDir: tmpDir });
    fs.writeFileSync(path.join(tmpDir, "CLIP_2026_test.mp4"), "0".repeat(8192));

    const list = await rec.listRecordings();
    assert.equal(list.length, 1);
    assert.equal(list[0].isClip, true);

    await assert.rejects(() => rec.deleteRecording("../secret.txt"), /invalide/i);
    const afterDel = await rec.deleteRecording("CLIP_2026_test.mp4");
    assert.equal(afterDel.length, 0);
  });

  it("cleanMediaTitleForLookup nettoie les préfixes IPTV, tags qualité et langues", () => {
    assert.equal(cleanMediaTitleForLookup("FR | Inception (2010) [4K] MULTI TRUEFRENCH"), "Inception");
    assert.equal(cleanMediaTitleForLookup("VOSTFR | Jujutsu.Kaisen.S02E05.1080p.WEB-DL"), "Jujutsu Kaisen");
  });

  it("StateStore gère le Quick Deck (ajout/suppression/backup) et les nouveaux paramètres (Thème, Entracte, Watchdog)", () => {
    const stateFile = path.join(tmpDir, "panel-state.json");
    const store = new StateStore(MOCK_CONFIG, { stateFile });

    assert.equal(store.getSettings().pauseIntermissionScreen, true);
    assert.equal(store.getSettings().autoFreezeFallback, true);
    assert.equal(store.getSettings().uiTheme, "default");

    store.updateSettings({ uiTheme: "oled", pauseIntermissionScreen: false, autoFreezeFallback: true });
    const deck = store.saveQuickDeckItem({
      label: "Canal+ Foot",
      icon: "⚽",
      color: "#10b981",
      kind: "iptv",
      payload: { type: "live", id: "555" },
    });
    assert.equal(deck.length, 1);
    assert.equal(deck[0].label, "Canal+ Foot");

    const backup = store.exportBackup();
    assert.equal(backup.data.quickDeck.length, 1);
    assert.equal(backup.data.settings.uiTheme, "oled");

    const targetStore = new StateStore(MOCK_CONFIG, { stateFile: path.join(tmpDir, "restored.json") });
    targetStore.importBackup(backup);
    assert.equal(targetStore.getQuickDeck().length, 1);
    assert.equal(targetStore.getSettings().uiTheme, "oled");

    const afterRemove = targetStore.removeQuickDeckItem(deck[0].id);
    assert.equal(afterRemove.length, 0);
  });

  it("SmoothMediaWritable aligne la première vidéo sur un IDR H.264 et capture le keyframe en mémoire", async () => {
    const sent = [];
    const keyframes = [];
    const writer = new SmoothMediaWritable({
      type: "video",
      waitForIdr: true,
      sendFn: (buf) => sent.push(buf),
      onKeyframe: (buf) => keyframes.push(buf),
    });

    // Frame 1 : non-IDR (NALU type 1) -> doit être ignorée avant le 1er IDR
    const nonIdr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x01, 0x02]);
    // Frame 2 : SPS (7) + PPS (8) + IDR (5) -> doit être envoyée et capturée pour l'aperçu live
    const idr = Buffer.from([
      0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e,
      0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
      0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
    ]);
    // Frame 3 : P-frame après IDR -> doit être envoyée
    const pFrame = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x03, 0x04]);

    const writePacket = (data, pts) =>
      new Promise((resolve, reject) => {
        writer.write(
          { data, pts: BigInt(pts), duration: BigInt(33), timeBase: { num: 1, den: 1000 }, free() {} },
          (err) => (err ? reject(err) : resolve())
        );
      });

    await writePacket(nonIdr, 0);
    await writePacket(idr, 33);
    await writePacket(pFrame, 66);
    writer.end();

    assert.equal(sent.length, 2, "La frame non-IDR initiale doit être ignorée jusqu'au premier IDR");
    assert.equal(keyframes.length, 1, "Le keyframe IDR doit être capturé pour l'aperçu zéro-connexion");
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildFfmpegArgs,
  buildOverlayFilters,
  escapeDrawtext,
} from "../src/services/streamManager.js";

const DEFAULT_QUALITY = {
  resolution: "1080p",
  width: 1920,
  height: 1080,
  fps: 30,
  bitrateVideo: 5500,
};

const DEFAULT_STREAM_CONFIG = {
  videoCodec: "H264",
  videoEncoder: "libx264",
  x264Preset: "veryfast",
  audioBitrate: 128,
};

const DEFAULT_IPTV_CONFIG = {
  userAgent: "TestAgent/1.0",
};

describe("FFmpeg args & drawtext", () => {
  it("escapeDrawtext remplace les apostrophes par \\u2019 et échappe les caractères spéciaux", () => {
    const out = escapeDrawtext("L'équipe: 100% [live], A;B\nC");
    assert.equal(out.includes("'"), false, "Aucune apostrophe ASCII ne doit rester");
    assert.ok(out.includes("L\u2019équipe"), "Apostrophe typographique attendue");
    assert.ok(out.includes("\\:"), "Deux-points échappé");
    assert.ok(out.includes("\\,"), "Virgule échappée");
    assert.ok(out.includes("\\;"), "Point-virgule échappé");
    assert.ok(out.includes("\\[live\\]"), "Crochets échappés");
    assert.equal(out.includes("\n"), false, "Sauts de ligne convertis en espace");
  });

  it("n'ajoute PAS -reconnect_at_eof 1 sur un manifest HLS (.m3u8 / ARTE / Kick)", () => {
    const hlsChannels = [
      { name: "ARTE Direct", url: "https://example.com/live/master.m3u8", type: "live", headers: {} },
      { name: "ARTE VOD", url: "https://example.com/manifest-arte/123", provider: "arte", type: "vod", headers: {} },
      { name: "Kick Stream", url: "https://example.com/stream", provider: "kick", type: "live", headers: {} },
    ];

    for (const ch of hlsChannels) {
      const args = buildFfmpegArgs(ch, DEFAULT_QUALITY, DEFAULT_STREAM_CONFIG, DEFAULT_IPTV_CONFIG);
      assert.equal(
        args.includes("-reconnect_at_eof"),
        false,
        `-reconnect_at_eof ne doit pas être présent pour ${ch.name}`
      );
      assert.ok(args.includes("-reconnect"), "-reconnect doit rester présent");
    }
  });

  it("ajoute -reconnect_at_eof 1 sur un flux HTTP non-HLS (MPEG-TS / MP4)", () => {
    const ch = {
      name: "Canal TS",
      url: "http://iptv.example.com/live/user/pass/123.ts",
      type: "live",
      headers: {},
    };
    const args = buildFfmpegArgs(ch, DEFAULT_QUALITY, DEFAULT_STREAM_CONFIG, DEFAULT_IPTV_CONFIG);
    const idx = args.indexOf("-reconnect_at_eof");
    assert.notEqual(idx, -1);
    assert.equal(args[idx + 1], "1");
  });

  it("active -ss et -readrate sur un flux VOD avec seekSec > 0", () => {
    const ch = {
      name: "Film Test",
      url: "http://cdn.example.com/movie.mp4",
      type: "vod",
      headers: {},
    };
    const args = buildFfmpegArgs(ch, DEFAULT_QUALITY, DEFAULT_STREAM_CONFIG, DEFAULT_IPTV_CONFIG, {
      seekSec: 125,
      volumePercent: 140,
    });
    const ssIdx = args.indexOf("-ss");
    assert.notEqual(ssIdx, -1);
    assert.equal(args[ssIdx + 1], "125");
    assert.ok(args.includes("-readrate"));
    const afIdx = args.indexOf("-af");
    assert.notEqual(afIdx, -1);
    assert.match(args[afIdx + 1], /volume=1\.40/);
  });

  it("gère la musique en mode audio seul sans flux vidéo", () => {
    const track = {
      name: "Daft Punk - Harder Better",
      type: "music",
      isMusic: true,
      url: "https://cdn.example.com/audio.webm",
      headers: {},
    };
    const args = buildFfmpegArgs(track, DEFAULT_QUALITY, DEFAULT_STREAM_CONFIG, DEFAULT_IPTV_CONFIG, {
      audioOnly: true,
    });
    assert.ok(args.includes("-vn"), "Le mode audio seul doit passer -vn");
    assert.ok(args.includes("libopus"), "Codec audio Opus attendu");
  });

  it("utilise atrim (sans -ss pré-input) lors d'un seek sur un flux musical HLS (.m3u8 SoundCloud)", () => {
    const scTrack = {
      name: "Tayc — Le miel",
      type: "music",
      isMusic: true,
      url: "https://playback.media-streaming.soundcloud.cloud/abc/aac_96k/playlist.m3u8?expires=123",
      headers: {},
    };
    for (const audioOnly of [true, false]) {
      const args = buildFfmpegArgs(scTrack, DEFAULT_QUALITY, DEFAULT_STREAM_CONFIG, DEFAULT_IPTV_CONFIG, {
        audioOnly,
        seekSec: 53,
        volumePercent: 40,
      });
      assert.equal(
        args.includes("-ss"),
        false,
        `Pas de -ss pré-input sur HLS musique (audioOnly=${audioOnly})`
      );
      const afIdx = args.indexOf("-af");
      assert.notEqual(afIdx, -1);
      assert.match(args[afIdx + 1], /^atrim=start=53,asetpts=PTS-STARTPTS,volume=0\.40,/);
    }
  });

  it("construit les overlays drawbox + drawtext lorsque logoMask et screenText sont actifs", () => {
    const filters = buildOverlayFilters(
      1920,
      1080,
      { enabled: true, zones: ["top-right"], boxColor: "#112233", text: "Live'TV", textColor: "#ffffff" },
      { enabled: true, text: "Bienvenue à l'émission", position: "bottom", scrolling: false }
    );
    assert.ok(filters.some((f) => f.startsWith("drawbox=")));
    assert.ok(filters.some((f) => f.includes("Live\u2019TV")));
    assert.ok(filters.some((f) => f.includes("l\u2019émission")));
  });
});

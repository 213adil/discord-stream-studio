import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeOutboundUrl,
  hasEmbeddedCredentials,
  isBlockedIp,
  safeDecodeUriComponent,
} from "../src/utils/urlSecurity.js";
import { sanitizeSecrets } from "../src/utils/logger.js";
import { StateStore } from "../src/services/stateStore.js";
import { AuthService } from "../src/services/authService.js";
import { isBlockedLocalFolderPath } from "../src/services/localLibraryService.js";
import { buildFfmpegArgs } from "../src/services/stream/ffmpegArgs.js";
import { buildRecorderFfmpegArgs } from "../src/services/recorderService.js";
import { StreamManager } from "../src/services/streamManager.js";

const MOCK_APP_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
  iptv: { mode: "xtream", userAgent: "TestUA/1.0" },
  stream: {
    defaultResolution: "1080p",
    defaultFps: 30,
    videoCodec: "H264",
    videoEncoder: "software",
    x264Preset: "superfast",
    audioBitrate: 192,
    ffmpegPath: "ffmpeg",
    ffmpegMode: "custom",
    viewerBufferMs: 150,
    maxAutoRetries: 3,
    retryDelayMs: 3000,
    stopLeavesVoice: false,
    streamPreview: false,
  },
};

describe("Security Hardening (VibeSec + OWASP + SAST)", () => {
  let tmpDir;
  let stateStore;
  let authService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-sec-test-"));
    stateStore = new StateStore(MOCK_APP_CONFIG, {
      stateFile: path.join(tmpDir, "panel-state.json"),
    });
    authService = new AuthService({ stateStore, config: MOCK_APP_CONFIG });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bloque les cibles SSRF (loopback, métadonnées cloud, schémas non HTTP, IP encodées)", async () => {
    assert.equal(isBlockedIp("127.0.0.1"), true);
    assert.equal(isBlockedIp("::1"), true);
    assert.equal(isBlockedIp("::ffff:127.0.0.1"), true);
    assert.equal(isBlockedIp("169.254.169.254"), true);
    assert.equal(isBlockedIp("192.168.1.20", { allowPrivateLan: false }), true);
    assert.equal(isBlockedIp("192.168.1.20", { allowPrivateLan: true }), false);
    assert.equal(isBlockedIp("169.254.169.254", { allowPrivateLan: true }), true);

    const blockedUrls = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://127.0.0.1:3000/api/settings",
      "http://localhost:3000/api/bootstrap",
      "http://[::1]:3000/",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://192.168.1.15/stream.m3u8",
    ];
    for (const u of blockedUrls) {
      await assert.rejects(
        () => assertSafeOutboundUrl(u, { allowPrivateLan: false, resolveDns: false }),
        (err) => err?.statusCode === 400
      );
    }

    const okPublic = await assertSafeOutboundUrl("https://cdn.example.com/live/stream.m3u8", {
      allowPrivateLan: false,
      resolveDns: false,
    });
    assert.equal(okPublic, "https://cdn.example.com/live/stream.m3u8");

    const okLan = await assertSafeOutboundUrl("http://192.168.1.50:8080/playlist.m3u", {
      allowPrivateLan: true,
      resolveDns: false,
    });
    assert.equal(okLan, "http://192.168.1.50:8080/playlist.m3u");
  });

  it("retire les URLs et headers sensibles de StreamManager.getStatus() et des backups", () => {
    assert.equal(hasEmbeddedCredentials("http://iptv.example:2103/live/alice/secretpass/42.ts"), true);
    assert.equal(hasEmbeddedCredentials("https://user:pass@example.com/list.m3u"), true);
    assert.equal(hasEmbeddedCredentials("https://twitch.tv/gotaga"), false);

    const mockClient = new EventEmitter();
    mockClient.user = null;
    const sm = new StreamManager(mockClient, MOCK_APP_CONFIG, { stateStore });
    sm.state.channel = {
      id: "42",
      type: "live",
      name: "DAZN 1 HD",
      group: "FR SPORT",
      logo: "https://cdn.example.com/logo.png",
      url: "http://iptv.example:2103/live/alice/secretpass/42.ts",
      audioUrl: "http://iptv.example:2103/live/alice/secretpass/42.aac",
      sourceUrl: "http://iptv.example:2103/live/alice/secretpass/42.ts",
      headers: { Cookie: "auth-token=supersecret", Authorization: "Bearer xyz" },
    };

    const st = sm.getStatus();
    assert.equal(st.channel.name, "DAZN 1 HD");
    assert.equal(st.channel.url, undefined);
    assert.equal(st.channel.audioUrl, undefined);
    assert.equal(st.channel.headers, undefined);
    assert.equal(st.channel.sourceUrl, undefined);

    // Sauvegarde d'une playlist contenant une URL Xtream -> purgée à l'export backup
    stateStore.savePlaylist({
      name: "Soirée Foot",
      items: [
        { type: "live", id: "42", name: "DAZN 1", url: "http://iptv.example:2103/live/alice/secretpass/42.ts" },
        { type: "twitch", id: "gotaga", name: "Gotaga", url: "https://www.twitch.tv/gotaga" },
      ],
    });
    const exported = stateStore.exportBackup();
    const jsonText = JSON.stringify(exported);
    assert.ok(!jsonText.includes("secretpass"), "Le mot de passe Xtream ne doit jamais figurer dans le backup");
    assert.ok(jsonText.includes("https://www.twitch.tv/gotaga"));
  });

  it("bloque le Mass Assignment et les dossiers système dangereux dans importBackup et LocalLibrary", () => {
    assert.equal(isBlockedLocalFolderPath("C:\\"), true);
    assert.equal(isBlockedLocalFolderPath("C:\\Windows\\System32"), true);
    assert.equal(isBlockedLocalFolderPath("/etc/nginx"), true);
    assert.equal(isBlockedLocalFolderPath("/root/.ssh"), true);
    assert.equal(isBlockedLocalFolderPath("/"), true);
    assert.equal(isBlockedLocalFolderPath(path.join(tmpDir, "Videos")), false);

    stateStore.importBackup({
      data: {
        settings: {
          uiTheme: "oled",
          lanAccessEnabled: true,
          watchPartyEnabled: true,
          injectedEvilFlag: "pwned",
        },
        localFolders: ["C:\\Windows", "/etc", path.join(tmpDir, "MesFilms")],
      },
    });

    const settings = stateStore.getSettings();
    assert.equal(settings.uiTheme, "oled");
    assert.equal(settings.lanAccessEnabled, false);
    assert.equal(settings.watchPartyEnabled, false);
    assert.equal(settings.injectedEvilFlag, undefined);
    assert.deepEqual(stateStore.getLocalFolders(), [path.join(tmpDir, "MesFilms")]);
  });

  it("empêche l'injection CRLF dans les headers FFmpeg (stream & recorder)", () => {
    const channel = {
      id: "1",
      type: "live",
      name: "Test",
      url: "https://cdn.example.com/live.ts",
      headers: {
        Referer: "https://ok.example/\r\nX-Injected: evil",
        Cookie: "sid=1\r\nX-Evil: 2",
      },
    };
    const streamArgs = buildFfmpegArgs(
      channel,
      { resolution: "1080p", width: 1920, height: 1080, fps: 30, bitrateVideo: 4500 },
      { ...MOCK_APP_CONFIG.stream, iptv: MOCK_APP_CONFIG.iptv },
      {}
    );
    const hdrIdx = streamArgs.indexOf("-headers");
    assert.ok(hdrIdx !== -1);
    const hdrVal = streamArgs[hdrIdx + 1];
    assert.ok(!hdrVal.includes("\r\nX-Injected:"));
    assert.ok(!hdrVal.includes("\r\nX-Evil:"));

    const recArgs = buildRecorderFfmpegArgs(channel, path.join(tmpDir, "out.mp4"), {
      iptvConfig: MOCK_APP_CONFIG.iptv,
    });
    const recHdrIdx = recArgs.indexOf("-headers");
    assert.ok(recHdrIdx !== -1);
    assert.ok(!recArgs[recHdrIdx + 1].includes("\r\nX-Injected:"));
  });

  it("impose >= 8 caractères pour le mot de passe Auth, sécurise X-Forwarded-Proto et redacte tous les secrets", () => {
    assert.throws(
      () => authService.setCredentials({ enabled: true, username: "admin", password: "1234" }),
      /8 caractères/
    );
    authService.setCredentials({ enabled: true, username: "admin", password: "long-secure-password" });
    assert.equal(authService.verifyPassword("wronguser", "long-secure-password"), false);

    // X-Forwarded-Proto ignoré sur connexion directe non-loopback
    const cookieRemote = authService.createSessionCookieHeader("admin", {
      socket: { remoteAddress: "192.168.1.40", encrypted: false },
      headers: { "x-forwarded-proto": "https" },
    });
    assert.ok(!cookieRemote.includes("; Secure"));

    // X-Forwarded-Proto accepté derrière reverse proxy local
    const cookieProxy = authService.createSessionCookieHeader("admin", {
      socket: { remoteAddress: "127.0.0.1", encrypted: false },
      headers: { "x-forwarded-proto": "https" },
    });
    assert.ok(cookieProxy.includes("; Secure"));

    // Redaction complète des logs (token factice synthétique)
    const fakeDiscordTok = "MAAAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCC";
    const cleaned = sanitizeSecrets(
      `Err token=${fakeDiscordTok} Authorization: Bearer mySecretJwt123 Cookie: sid=abc; auth=xyz`
    );
    assert.ok(!cleaned.includes(fakeDiscordTok));
    assert.ok(!cleaned.includes("mySecretJwt123"));
    assert.ok(!cleaned.includes("sid=abc"));

    // safeDecodeUriComponent -> 400 propre
    assert.throws(() => safeDecodeUriComponent("%E0%A4%A"), (err) => err?.statusCode === 400);
  });
});

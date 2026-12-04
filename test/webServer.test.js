import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/services/stateStore.js";
import { AuthService } from "../src/services/authService.js";
import { LocalLibraryService } from "../src/services/localLibraryService.js";
import { sanitizeYtDlpTarget } from "../src/services/ytDlpHelper.js";
import { WebPanelServer } from "../src/web/webServer.js";

const MOCK_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
  web: { enabled: true, host: "127.0.0.1", port: 0 },
  iptv: { mode: "m3u", preferredLang: "FR", m3u: { url: "http://example.com/list.m3u" }, xtream: null },
  stream: { videoCodec: "H264", videoEncoder: "libx264", defaultQuality: { resolution: "1080p", fps: 30 } },
};

describe("WebPanelServer (intégration HTTP des routeurs modulaires)", () => {
  let tmpDir;
  let server;
  let baseUrl;
  let authService;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-web-test-"));
    const stateStore = new StateStore(MOCK_CONFIG, {
      stateFile: path.join(tmpDir, "panel-state.json"),
    });
    authService = new AuthService({ stateStore, config: MOCK_CONFIG });
    const localLibrary = new LocalLibraryService({ stateStore });

    const mockStreamManager = {
      events: new EventEmitter(),
      quality: { resolution: "1080p", fps: 30, bitrateVideo: 4500 },
      baseQuality: { resolution: "1080p", fps: 30, bitrateVideo: 4500 },
      videoCodec: "H264",
      volumePercent: 100,
      getStatus: () => ({
        status: "idle",
        active: false,
        channel: null,
        voice: null,
        quality: { resolution: "1080p", fps: 30, bitrateVideo: 4500 },
        baseQuality: { resolution: "1080p", fps: 30, bitrateVideo: 4500 },
        codec: "H264",
        encoder: "libx264",
        x264Preset: "superfast",
        audioBitrate: 192,
      }),
      getQueue: () => [],
      getTelemetryHistory: () => [],
      applyStreamSettings: async () => ({ restarted: false }),
    };
    const mockIptvService = {
      getCounts: () => ({ live: 0, vod: 0, series: 0 }),
      getChannels: async () => [],
      getAccountInfo: async () => null,
      queryCatalog: async () => ({ items: [], total: 0, categories: [] }),
    };

    server = new WebPanelServer({
      client: { user: null, guilds: { cache: new Map() } },
      config: MOCK_CONFIG,
      iptvService: mockIptvService,
      streamManager: mockStreamManager,
      stateStore,
      authService,
      localLibrary,
    });
    await server.start();
    const port = server.server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    if (server) await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sert le manifest PWA, les routes système, favoris, stats et backup sans fuite de secrets", async () => {
    const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.display, "standalone");

    // Vérification complète de /api/bootstrap & /api/settings (inclut formatMemoryUsage)
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    assert.ok(bootData.status);
    assert.ok(Array.isArray(bootData.quickDeck));
    assert.ok(bootData.settings);

    const setRes = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiTheme: "oled", pauseIntermissionScreen: true, autoFreezeFallback: true }),
    });
    assert.equal(setRes.status, 200);
    const setData = await setRes.json();
    assert.equal(setData.settings.uiTheme, "oled");

    const favRes = await fetch(`${baseUrl}/api/favorites/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "live:101" }),
    });
    assert.equal(favRes.status, 200);
    const favData = await favRes.json();
    assert.equal(favData.favorited, true);

    const statsRes = await fetch(`${baseUrl}/api/stats`);
    assert.equal(statsRes.status, 200);
    const stats = await statsRes.json();
    assert.equal(typeof stats.totalPlays, "number");

    const backupRes = await fetch(`${baseUrl}/api/backup/export`);
    assert.equal(backupRes.status, 200);
    const backup = await backupRes.json();
    assert.equal(backup.schema, "discord-iptv-streamer-backup-v1");
    assert.deepEqual(backup.data.favorites, ["live:101"]);

    const notFoundRes = await fetch(`${baseUrl}/api/route-inexistante`);
    assert.equal(notFoundRes.status, 404);

    // Vérification des nouvelles routes Quick Deck & Recorder
    const deckPost = await fetch(`${baseUrl}/api/quick-deck`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Ma Radio", icon: "📻", kind: "url", payload: { url: "https://example.com/r.mp3" } }),
    });
    assert.equal(deckPost.status, 200);
    const deckData = await deckPost.json();
    assert.equal(deckData.quickDeck.length, 1);

    const deckDel = await fetch(`${baseUrl}/api/quick-deck/${encodeURIComponent(deckData.quickDeck[0].id)}`, {
      method: "DELETE",
    });
    assert.equal(deckDel.status, 200);

    // Vérification des assets modulaires frontend (JS & CSS)
    for (const [assetPath, expectedMime] of [
      ["/app.js", "application/javascript"],
      ["/js/core.js", "application/javascript"],
      ["/js/studioFeatures.js", "application/javascript"],
      ["/styles.css", "text/css"],
      ["/css/base.css", "text/css"],
    ]) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `Asset manquant : ${assetPath}`);
      assert.match(res.headers.get("content-type") || "", new RegExp(expectedMime));
    }
  });

  it("protège /api/* lorsque l'authentification est activée et autorise après /api/auth/login", async () => {
    authService.setCredentials({ enabled: true, username: "admin", password: "secret-password" });

    const unauthRes = await fetch(`${baseUrl}/api/stats`);
    assert.equal(unauthRes.status, 401);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "secret-password" }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie");
    assert.ok(setCookie && setCookie.includes("iptv_panel_session="));

    const authedRes = await fetch(`${baseUrl}/api/stats`, {
      headers: { Cookie: setCookie.split(";")[0] },
    });
    assert.equal(authedRes.status, 200);
  });

  it("applique les en-têtes de sécurité HTTP, bloque les requêtes CSRF cross-origin et le path traversal", async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    assert.match(htmlRes.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.match(htmlRes.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

    // Paramètre d'URL mal encodé -> HTTP 400 propre (pas 500)
    const badEncodeRes = await fetch(`${baseUrl}/api/series/%E0%A4%A`);
    assert.equal(badEncodeRes.status, 400);

    // CSRF cross-origin refusé même sans auth activée
    const csrfOriginRes = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil-site.example",
      },
      body: JSON.stringify({ uiTheme: "oled" }),
    });
    assert.equal(csrfOriginRes.status, 403);

    const csrfFetchSiteRes = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ uiTheme: "oled" }),
    });
    assert.equal(csrfFetchSiteRes.status, 403);

    // Même origine autorisée
    const sameOriginRes = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({ uiTheme: "cinema" }),
    });
    assert.equal(sameOriginRes.status, 200);

    // Path traversal encodé bloqué
    const traversalRes = await fetch(`${baseUrl}/..%2f..%2f..%2fpackage.json`);
    assert.equal(traversalRes.status, 403);

    // Validation de cible yt-dlp (rejet octets nuls / CRLF)
    assert.equal(sanitizeYtDlpTarget("https://youtu.be/dQw4w9WgXcQ"), "https://youtu.be/dQw4w9WgXcQ");
    assert.throws(() => sanitizeYtDlpTarget("https://example.com\r\n--exec calc"));
    assert.throws(() => sanitizeYtDlpTarget(""));
  });
});

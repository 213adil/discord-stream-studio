import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MediaProvidersService, parseLrcLyrics } from "../src/services/mediaProvidersService.js";
import { generateQrCodeSvg } from "../src/utils/qrCodeSvg.js";
import { sanitizeSecrets } from "../src/utils/logger.js";

describe("Utilitaires & Paroles", () => {
  it("parseLrcLyrics parse les timestamps LRC et trie chronologiquement", () => {
    const lrc = `
[ti:Test Song]
[00:12.50]Deuxième ligne
[00:05.00]Première ligne
[01:02.25]Troisième ligne
`;
    const entries = parseLrcLyrics(lrc);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].text, "Première ligne");
    assert.equal(entries[0].timeSec, 5);
    assert.equal(entries[1].timeSec, 12.5);
    assert.equal(entries[2].timeSec, 62.25);
  });

  it("generateQrCodeSvg produit un SVG valide et autonome", () => {
    const svg = generateQrCodeSvg("http://192.168.1.25:3000", { pixelSize: 184 });
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.endsWith("</svg>"));
    assert.ok(svg.includes('width="184"'));
    assert.ok(svg.includes("<path d="));
  });

  it("sanitizeSecrets masque les identifiants Xtream, Basic Auth et query params sensibles", () => {
    const xtreamUrl = "http://tv.example.com:8080/live/monuser/monpass123/456.ts";
    assert.equal(sanitizeSecrets(xtreamUrl).includes("monuser"), false);
    assert.equal(sanitizeSecrets(xtreamUrl).includes("monpass123"), false);

    const queryUrl = "http://tv.example.com/player_api.php?username=alice&password=secret99&token=abc";
    const cleaned = sanitizeSecrets(queryUrl);
    assert.equal(cleaned.includes("alice"), false);
    assert.equal(cleaned.includes("secret99"), false);
    assert.equal(cleaned.includes("abc"), false);

    const basicUrl = "https://bob:topsecret@host.example.com/stream";
    assert.equal(sanitizeSecrets(basicUrl).includes("topsecret"), false);
  });

  it("MediaProvidersService expose tous les providers modulaires et détecte les plateformes de clips", () => {
    const svc = new MediaProvidersService({ stateStore: null });
    for (const methodName of [
      "getTwitchTopStreams",
      "resolveTwitchPlayable",
      "searchYouTube",
      "resolveYouTubePlayable",
      "searchDeezer",
      "searchYtMusic",
      "resolveSpotifyUrl",
      "searchSoundCloud",
      "searchRadios",
      "getArteCatalog",
      "getOfficialAnimeYouTube",
      "getFranceTvCatalog",
      "getKickStreams",
      "detectClipPlatform",
      "resolveSocialClipPlayable",
      "resolveMusicPlayable",
    ]) {
      assert.equal(typeof svc[methodName], "function", `Méthode manquante : ${methodName}`);
    }

    assert.equal(svc.detectClipPlatform("https://www.tiktok.com/@user/video/123"), "TikTok");
    assert.equal(svc.detectClipPlatform("https://x.com/user/status/123"), "X / Twitter");
    assert.equal(svc.detectClipPlatform("https://clips.twitch.tv/AbcDef"), "Clip Twitch");
    assert.equal(svc.detectClipPlatform("https://www.youtube.com/shorts/xyz"), "YouTube Shorts");
  });
});

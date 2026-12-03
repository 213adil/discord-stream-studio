import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/services/stateStore.js";

const MOCK_APP_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
};

describe("StateStore (isolé en dossier temporaire)", () => {
  let tmpDir;
  let stateFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-state-test-"));
    stateFile = path.join(tmpDir, "panel-state.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persiste les favoris, reprises VOD et stats sans toucher au vrai data/panel-state.json", () => {
    const store = new StateStore(MOCK_APP_CONFIG, { stateFile });
    const t1 = store.toggleFavorite("live:42");
    assert.equal(t1.favorited, true);
    assert.deepEqual(t1.favorites, ["live:42"]);

    store.saveResumePosition("vod:99", { positionSec: 312, durationSec: 3600, name: "Film Test" });
    store.recordPlaybackStart({ id: "99", name: "Film Test", type: "vod" });
    store.recordPlaybackSeconds({ id: "99", name: "Film Test", type: "vod" }, 120);

    // Recharge depuis le fichier temporaire
    const reloaded = new StateStore(MOCK_APP_CONFIG, { stateFile });
    assert.deepEqual(reloaded.getFavorites(), ["live:42"]);
    assert.equal(reloaded.getResumePosition("vod:99")?.positionSec, 312);
    const stats = reloaded.getStatsSnapshot();
    assert.equal(stats.totalPlays, 1);
    assert.equal(stats.totalSeconds, 120);
  });

  it("exportBackup() n'expose JAMAIS de secrets (auth, mediaAccounts, cookies, clés API, profils IPTV)", () => {
    const store = new StateStore(MOCK_APP_CONFIG, { stateFile });
    store.updateAuthConfig({
      enabled: true,
      username: "admin",
      passwordHash: "SUPER_SECRET_HASH_123",
      passwordSalt: "SUPER_SECRET_SALT_456",
      sessionSecret: "SUPER_SECRET_SESSION_789",
    });
    store.updateMediaAccounts({
      twitchToken: "TWITCH_OAUTH_SECRET",
      youtubeCookies: "SID=YT_COOKIE_SECRET",
      deezerArl: "DEEZER_ARL_SECRET",
      debridProvider: "realdebrid",
      debridApiKey: "DEBRID_API_KEY_SECRET",
    });
    store.toggleFavorite("live:1");

    const backup = store.exportBackup();
    const serialized = JSON.stringify(backup);

    assert.equal(backup.schema, "discord-iptv-streamer-backup-v1");
    for (const secret of [
      "SUPER_SECRET_HASH_123",
      "SUPER_SECRET_SALT_456",
      "SUPER_SECRET_SESSION_789",
      "TWITCH_OAUTH_SECRET",
      "YT_COOKIE_SECRET",
      "DEEZER_ARL_SECRET",
      "DEBRID_API_KEY_SECRET",
    ]) {
      assert.equal(serialized.includes(secret), false, `Fuite de secret détectée dans exportBackup: ${secret}`);
    }
    assert.equal("auth" in backup.data, false);
    assert.equal("mediaAccounts" in backup.data, false);
    assert.equal("iptvProfiles" in backup.data, false);
  });

  it("importBackup() restaure proprement les données exportées", () => {
    const source = new StateStore(MOCK_APP_CONFIG, { stateFile });
    source.toggleFavorite("live:7");
    source.updateSettings({ volume: 85, musicAudioOnly: false });
    const backup = source.exportBackup();

    const targetFile = path.join(tmpDir, "target-state.json");
    const target = new StateStore(MOCK_APP_CONFIG, { stateFile: targetFile });
    const res = target.importBackup(backup);

    assert.ok(res.restored.length >= 2);
    assert.deepEqual(target.getFavorites(), ["live:7"]);
    assert.equal(target.getSettings().volume, 85);
    assert.equal(target.getSettings().musicAudioOnly, false);
  });
});

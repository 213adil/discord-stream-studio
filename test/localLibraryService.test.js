import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/services/stateStore.js";
import { LocalLibraryService } from "../src/services/localLibraryService.js";

const MOCK_APP_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
};

describe("LocalLibraryService", () => {
  let tmpDir;
  let mediaDir;
  let stateStore;
  let library;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-local-test-"));
    mediaDir = path.join(tmpDir, "Animes", "Frieren");
    fs.mkdirSync(mediaDir, { recursive: true });
    // Crée des épisodes volontairement dans le désordre lexicographique (1, 10, 2)
    for (const name of ["Frieren_E10.mkv", "Frieren_E2.mkv", "Frieren_E1.mkv", "readme.txt"]) {
      fs.writeFileSync(path.join(mediaDir, name), "dummy");
    }

    stateStore = new StateStore(MOCK_APP_CONFIG, {
      stateFile: path.join(tmpDir, "panel-state.json"),
    });
    library = new LocalLibraryService({ stateStore });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuse d'indexer la racine système ou C:\\Windows", async () => {
    const root = path.parse(tmpDir).root;
    await assert.rejects(() => library.addFolder(root), /sous-dossier spécifique/i);
    if (process.platform === "win32") {
      await assert.rejects(() => library.addFolder("C:\\Windows"), /sous-dossier spécifique/i);
    }
  });

  it("trie naturellement les épisodes (E1, E2, E10) et génère seriesContext", async () => {
    await library.addFolder(path.join(tmpDir, "Animes"));
    const result = await library.scan({ force: true });

    assert.equal(result.total, 3, "Ignore readme.txt et garde uniquement les 3 vidéos");
    assert.deepEqual(
      result.files.map((f) => f.fileName),
      ["Frieren_E1.mkv", "Frieren_E2.mkv", "Frieren_E10.mkv"]
    );

    const ep1 = result.files[0];
    const resolved = await library.resolveLocalPlayable(ep1.id);
    assert.equal(resolved.playable.provider, "local");
    assert.ok(resolved.seriesContext);
    assert.equal(resolved.seriesContext.episodeIndex, 0);
    assert.equal(resolved.seriesContext.episodes.length, 3);
    assert.equal(resolved.seriesContext.episodes[2].title, "Frieren E10");
  });
});

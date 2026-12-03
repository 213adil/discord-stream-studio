import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();

function listFilesRecursive(dir, extFilter) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, extFilter));
    } else if (!extFilter || extFilter.includes(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

describe("Intégrité statique du projet", () => {
  it("tous les fichiers .js de src/ passent node --check", () => {
    const jsFiles = listFilesRecursive(path.join(ROOT, "src"), [".js"]);
    assert.ok(jsFiles.length > 0);
    for (const file of jsFiles) {
      const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(
        res.status,
        0,
        `Erreur de syntaxe dans ${path.relative(ROOT, file)}:\n${res.stderr}`
      );
    }
  });

  it('chaque $("id") du frontend existe comme id="..." dans index.html', () => {
    const htmlPath = path.join(ROOT, "src", "web", "public", "index.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

    const frontendJsFiles = listFilesRecursive(path.join(ROOT, "src", "web", "public"), [".js"]);
    assert.ok(frontendJsFiles.length > 0);

    const missing = [];
    for (const file of frontendJsFiles) {
      const code = fs.readFileSync(file, "utf8");
      for (const m of code.matchAll(/\$\("([^"]+)"\)/g)) {
        const id = m[1];
        if (!htmlIds.has(id)) {
          missing.push(`${path.relative(ROOT, file)} -> #${id}`);
        }
      }
    }
    assert.deepEqual(missing, [], `IDs DOM manquants dans index.html : ${missing.join(", ")}`);
  });

  it("n'utilise aucun <canvas> dans le panel web (règle DPI Windows)", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "web", "public", "index.html"), "utf8");
    assert.equal(/<canvas\b/i.test(html), false, "Balise <canvas> interdite dans index.html");

    const frontendJsFiles = listFilesRecursive(path.join(ROOT, "src", "web", "public"), [".js"]);
    for (const file of frontendJsFiles) {
      const code = fs.readFileSync(file, "utf8");
      assert.equal(
        /createElement\(["']canvas["']\)/i.test(code),
        false,
        `createElement("canvas") interdit dans ${path.relative(ROOT, file)}`
      );
    }
  });

  it("index.html inclut un paramètre de cache-busting ?v=... sur CSS et JS", () => {
    const html = fs.readFileSync(path.join(ROOT, "src", "web", "public", "index.html"), "utf8");
    assert.match(html, /href="\/styles\.css\?v=[^"]+"/);
    assert.match(html, /src="\/app\.js\?v=[^"]+"/);
  });

  it("tous les imports ES modules et @import CSS du frontend résolvent vers des fichiers/exports valides", () => {
    const pubDir = path.join(ROOT, "src", "web", "public");

    // 1. Vérifier les @import de styles.css
    const cssMain = fs.readFileSync(path.join(pubDir, "styles.css"), "utf8");
    for (const m of cssMain.matchAll(/@import\s+url\(["']([^"']+)["']\)/g)) {
      const rel = m[1].split("?")[0];
      const target = path.resolve(pubDir, rel);
      assert.ok(fs.existsSync(target), `Feuille CSS importée introuvable : ${rel}`);
    }

    // 2. Vérifier tous les imports ESM du frontend
    const jsFiles = listFilesRecursive(pubDir, [".js"]);
    const exportsByFile = new Map();
    for (const file of jsFiles) {
      const code = fs.readFileSync(file, "utf8");
      const exps = new Set();
      for (const m of code.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|class)\s+([\w$]+)/gm)) {
        exps.add(m[1]);
      }
      exportsByFile.set(path.resolve(file), exps);
    }

    for (const file of jsFiles) {
      const code = fs.readFileSync(file, "utf8");
      for (const m of code.matchAll(/import\s+\{([^}]+)\}\s+from\s+"([^"]+)"/g)) {
        const names = m[1].split(",").map((s) => s.trim()).filter(Boolean);
        const spec = m[2].split("?")[0];
        const target = path.resolve(path.dirname(file), spec);
        const targetExps = exportsByFile.get(target);
        assert.ok(targetExps, `Module frontend introuvable : ${spec} (importé par ${path.relative(ROOT, file)})`);
        for (const n of names) {
          assert.ok(
            targetExps.has(n),
            `Export "${n}" introuvable dans ${spec} (importé par ${path.relative(ROOT, file)})`
          );
        }
      }
    }
  });

  it("aucun module backend ne référence un helper exporté sans l'importer (ex: mediaUtils)", () => {
    const srcFiles = listFilesRecursive(path.join(ROOT, "src"), [".js"]).filter(
      (f) => !f.includes(`${path.sep}web${path.sep}public${path.sep}`)
    );
    const mediaUtilsPath = path.join(ROOT, "src", "services", "media", "mediaUtils.js");
    const utilsCode = fs.readFileSync(mediaUtilsPath, "utf8");
    const utilExports = [...utilsCode.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+([\w$]+)/gm)].map(
      (m) => m[1]
    );

    const missing = [];
    for (const file of srcFiles) {
      if (path.resolve(file) === path.resolve(mediaUtilsPath)) continue;
      const code = fs.readFileSync(file, "utf8");
      const stripped = code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
      for (const sym of utilExports) {
        const useRe = new RegExp(`(?<![.\\w$])${sym}(?!\\w|\\$|\\s*:)`, "g");
        if (!useRe.test(stripped)) continue;
        const declRe = new RegExp(
          `(?:^import\\b[^;]*?\\b${sym}\\b[^;]*?\\bfrom\\b)|(?:\\b(?:function|const|let|var|class)\\s+${sym}\\b)`,
          "m"
        );
        if (!declRe.test(code)) {
          missing.push(`${path.relative(ROOT, file)} -> ${sym}`);
        }
      }
    }
    assert.deepEqual(missing, [], `Imports manquants détectés : ${missing.join(", ")}`);
  });
});

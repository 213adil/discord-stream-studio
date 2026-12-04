import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("LocalLibrary");

const VIDEO_EXTS = new Set([".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v", ".ts", ".flv", ".wmv"]);
const MAX_SCAN_DEPTH = 4;
const MAX_FILES = 1000;

const BLOCKED_LINUX_PREFIXES = [
  "/etc", "/root", "/proc", "/sys", "/dev", "/boot", "/bin", "/sbin", "/usr", "/var",
];

/**
 * Vérifie si un chemin de dossier pointe vers la racine ou un dossier système sensible (Windows + Linux).
 */
export function isBlockedLocalFolderPath(rawPath) {
  const clean = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
  if (!clean || clean.includes("\0")) return true;
  const rawPosix = clean.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
  // Bloque la racine "/" et toute racine de lecteur Windows ("C:\", "D:/") sur tous les OS
  if (!rawPosix || /^[a-z]:$/i.test(rawPosix)) return true;

  const resolved = path.resolve(clean);
  if (resolved === path.parse(resolved).root) return true;

  const normalizedPosix = resolved.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
  for (const candidate of [rawPosix, normalizedPosix]) {
    if (
      candidate === "c:/windows" ||
      candidate.startsWith("c:/windows/") ||
      candidate === "c:/program files" ||
      candidate.startsWith("c:/program files/") ||
      candidate === "c:/program files (x86)" ||
      candidate.startsWith("c:/program files (x86)/")
    ) {
      return true;
    }
    for (const prefix of BLOCKED_LINUX_PREFIXES) {
      if (candidate === prefix || candidate.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

const naturalCollator = new Intl.Collator("fr", { numeric: true, sensitivity: "base" });

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} Go`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(0)} Mo`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} Ko`;
  return `${b} o`;
}

function cleanVideoTitle(filename) {
  const base = path.basename(filename, path.extname(filename));
  return base.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim() || base;
}

function makeFileId(fullPath) {
  return crypto.createHash("sha1").update(path.resolve(fullPath).toLowerCase()).digest("hex").slice(0, 16);
}

/**
 * Service d'exploration de la Vidéothèque locale du PC :
 * - Parcourt uniquement les dossiers explicitement ajoutés par l'utilisateur
 * - Trie naturellement les épisodes (E1, E2, ..., E10)
 * - Construit automatiquement le contexte "série" du dossier pour l'enchaînement auto
 */
export class LocalLibraryService {
  /**
   * @param {{ stateStore: import("./stateStore.js").StateStore }} deps
   */
  constructor({ stateStore }) {
    this.stateStore = stateStore;
    /** @type {Map<string, any>} */
    this._fileIndex = new Map();
    this._lastScanAt = 0;
    this._cachedItems = [];
  }

  getFolders() {
    const saved = this.stateStore.getLocalFolders();
    if (saved.length > 0) return saved;
    // Propose le dossier Vidéos standard par défaut s'il existe
    const defaultVideos = path.join(os.homedir(), "Videos");
    if (fs.existsSync(defaultVideos)) {
      return [defaultVideos];
    }
    return [];
  }

  async addFolder(rawPath) {
    const clean = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
    if (!clean) throw new Error("Chemin de dossier requis.");
    const resolved = path.resolve(clean);

    // Empêche d'indexer la racine système ou les répertoires sensibles (Windows & Linux)
    if (isBlockedLocalFolderPath(resolved)) {
      throw new Error("Choisis un sous-dossier spécifique (ex. C:\\Users\\...\\Videos ou D:\\Animes).");
    }

    let stat;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      throw new Error(`Dossier introuvable : ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Ce chemin n'est pas un dossier : ${resolved}`);
    }

    const realResolved = await fsp.realpath(resolved).catch(() => resolved);
    if (isBlockedLocalFolderPath(realResolved)) {
      throw new Error("Ce dossier pointe vers un chemin système interdit.");
    }

    const list = this.stateStore.addLocalFolder(realResolved);
    this._lastScanAt = 0;
    return list;
  }

  removeFolder(folderPath) {
    const list = this.stateStore.removeLocalFolder(folderPath);
    this._lastScanAt = 0;
    return list;
  }

  async _scanDir(dirPath, rootPath, depth, results, rootRealPath = rootPath) {
    if (depth > MAX_SCAN_DEPTH || results.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => naturalCollator.compare(a.name, b.name));
    const rootPrefix = rootRealPath.endsWith(path.sep) ? rootRealPath : `${rootRealPath}${path.sep}`;

    for (const ent of entries) {
      if (results.length >= MAX_FILES) break;
      if (ent.name.startsWith(".") || ent.name.startsWith("$")) continue;
      if (ent.isSymbolicLink?.()) continue; // Bloque l'évasion hors dossier via lien symbolique

      const fullPath = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        const realSub = await fsp.realpath(fullPath).catch(() => null);
        if (!realSub || (realSub !== rootRealPath && !realSub.startsWith(rootPrefix))) continue;
        await this._scanDir(fullPath, rootPath, depth + 1, results, rootRealPath);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        let stat;
        try {
          const realFile = await fsp.realpath(fullPath);
          if (!realFile.startsWith(rootPrefix)) continue;
          stat = await fsp.stat(realFile);
        } catch {
          continue;
        }
        const relDir = path.relative(rootPath, dirPath);
        const rootName = path.basename(rootPath) || rootPath;
        const folderLabel = relDir ? `${rootName} / ${relDir.replaceAll("\\", " / ")}` : rootName;
        const id = makeFileId(fullPath);

        results.push({
          id,
          name: cleanVideoTitle(ent.name),
          fileName: ent.name,
          ext: ext.slice(1).toUpperCase(),
          fullPath,
          dirPath,
          folderLabel,
          sizeBytes: stat.size,
          sizeText: formatBytes(stat.size),
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }

  async scan({ force = false, q = "", folder = "" } = {}) {
    const folders = this.getFolders();
    const isFresh = !force && this._lastScanAt > 0 && Date.now() - this._lastScanAt < 20_000;

    if (!isFresh) {
      const all = [];
      for (const root of folders) {
        if (!isBlockedLocalFolderPath(root) && fs.existsSync(root)) {
          const rootReal = await fsp.realpath(root).catch(() => root);
          if (!isBlockedLocalFolderPath(rootReal)) {
            await this._scanDir(root, root, 0, all, rootReal);
          }
        }
      }
      this._cachedItems = all;
      this._fileIndex.clear();
      for (const item of all) {
        this._fileIndex.set(item.id, item);
      }
      this._lastScanAt = Date.now();
      logger.debug(`Vidéothèque locale scannée : ${all.length} vidéo(s) dans ${folders.length} dossier(s).`);
    }

    const groupCounts = new Map();
    for (const it of this._cachedItems) {
      groupCounts.set(it.folderLabel, (groupCounts.get(it.folderLabel) || 0) + 1);
    }
    const groups = [...groupCounts.entries()].map(([name, count]) => ({ name, count }));

    const cleanQ = String(q || "").trim().toLowerCase();
    const cleanFolder = String(folder || "").trim();

    const filtered = this._cachedItems.filter((it) => {
      if (cleanFolder && it.folderLabel !== cleanFolder) return false;
      if (cleanQ) {
        const hay = `${it.name} ${it.fileName} ${it.folderLabel}`.toLowerCase();
        if (!hay.includes(cleanQ)) return false;
      }
      return true;
    });

    return {
      folders,
      groups,
      total: filtered.length,
      files: filtered.slice(0, 300).map((f) => ({
        id: f.id,
        name: f.name,
        fileName: f.fileName,
        ext: f.ext,
        folderLabel: f.folderLabel,
        sizeText: f.sizeText,
        mtimeMs: f.mtimeMs,
      })),
    };
  }

  /**
   * Résout un fileId scanné en objet jouable + contexte série (autres vidéos du même dossier)
   * pour bénéficier de l'épisode suivant automatique et des boutons Précédent / Suivant.
   */
  async resolveLocalPlayable(fileId) {
    if (!this._fileIndex.has(fileId)) {
      await this.scan({ force: true });
    }
    const item = this._fileIndex.get(String(fileId || ""));
    if (!item || !fs.existsSync(item.fullPath)) {
      throw new Error("Fichier local introuvable ou hors de tes dossiers autorisés.");
    }

    // Siblings triés naturellement dans le même dossier (pour auto-next episode !)
    const siblings = this._cachedItems
      .filter((x) => x.dirPath === item.dirPath)
      .sort((a, b) => naturalCollator.compare(a.fileName, b.fileName));

    const idx = siblings.findIndex((x) => x.id === item.id);
    const seriesContext =
      siblings.length > 1 && idx !== -1
        ? {
            seriesId: `local-${makeFileId(item.dirPath)}`,
            seriesName: item.folderLabel,
            episodeIndex: idx,
            episodes: siblings.map((s, i) => ({
              id: s.id,
              episodeNum: i + 1,
              title: s.name,
              group: s.folderLabel,
              logo: "",
              type: "episode",
              url: s.fullPath,
            })),
          }
        : null;

    const playable = {
      id: `local-${item.id}`,
      type: "vod",
      provider: "local",
      name: item.name,
      group: `Local · ${item.folderLabel}`,
      logo: "",
      url: item.fullPath,
      sourceUrl: item.fullPath,
      isLive: false,
      headers: {},
    };

    return { playable, seriesContext };
  }
}

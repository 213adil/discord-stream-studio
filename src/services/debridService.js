import { createLogger, sanitizeSecrets } from "../utils/logger.js";

const logger = createLogger("Debrid");

const RD_API = "https://api.real-debrid.com/rest/1.0";
const AD_API = "https://api.alldebrid.com/v4";
const TB_API = "https://api.torbox.app/v1/api";
const AD_AGENT = "discord-iptv-streamer";

const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v|ts|m2ts|flv|wmv)$/i;
const AUDIO_EXT_RE = /\.(mp3|flac|m4a|aac|ogg|opus|wav)$/i;

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} Go`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(0)} Mo`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} Ko`;
  return `${b} o`;
}

async function fetchJson(url, options = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const detail = json?.error || json?.detail || json?.message || text?.slice(0, 140) || `HTTP ${res.status}`;
      throw new Error(`API Débrideur (${res.status}) : ${detail}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Client API officiel pour les services de Cloud Debrid personnels :
 * - Real-Debrid (api.real-debrid.com)
 * - AllDebrid (api.alldebrid.com)
 * - TorBox (api.torbox.app)
 *
 * Permet d'accéder aux fichiers de votre propre cloud Debrid et de convertir un lien
 * magnet / lien hébergé fourni par l'utilisateur en flux HTTPS direct (sans P2P local).
 */
export class DebridService {
  /**
   * @param {{ stateStore: import("./stateStore.js").StateStore }} deps
   */
  constructor({ stateStore }) {
    this.stateStore = stateStore;
  }

  _getCreds() {
    const acc = this.stateStore.getMediaAccounts({ includeSecrets: true });
    const provider = String(acc.debridProvider || "").toLowerCase().trim();
    const apiKey = String(acc.debridApiKey || "").trim();
    return { provider, apiKey };
  }

  _requireCreds() {
    const { provider, apiKey } = this._getCreds();
    if (!provider || !["realdebrid", "alldebrid", "torbox"].includes(provider) || !apiKey) {
      throw new Error(
        "Aucun compte débrideur configuré. Renseigne ta clé API (Real-Debrid, AllDebrid ou TorBox) dans Paramètres → Comptes Médias."
      );
    }
    return { provider, apiKey };
  }

  async getAccountStatus() {
    const { provider, apiKey } = this._getCreds();
    if (!provider || !apiKey) {
      return { connected: false, provider: provider || "", username: "", premium: false, expiresAt: null };
    }

    try {
      if (provider === "realdebrid") {
        const u = await fetchJson(`${RD_API}/user`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        return {
          connected: true,
          provider: "realdebrid",
          providerLabel: "Real-Debrid",
          username: u.username || u.email || "Real-Debrid",
          premium: Number(u.premium || 0) > 0,
          expiresAt: u.expiration || null,
        };
      }

      if (provider === "alldebrid") {
        const res = await fetchJson(`${AD_API}/user?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}`);
        if (res?.status !== "success") {
          throw new Error(res?.error?.message || "Clé API AllDebrid invalide.");
        }
        const u = res.data?.user || {};
        return {
          connected: true,
          provider: "alldebrid",
          providerLabel: "AllDebrid",
          username: u.username || "AllDebrid",
          premium: Boolean(u.isPremium),
          expiresAt: u.premiumUntil ? new Date(Number(u.premiumUntil) * 1000).toISOString() : null,
        };
      }

      if (provider === "torbox") {
        const res = await fetchJson(`${TB_API}/user/me?settings=false`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!res?.success) {
          throw new Error(res?.detail || "Clé API TorBox invalide.");
        }
        const u = res.data || {};
        return {
          connected: true,
          provider: "torbox",
          providerLabel: "TorBox",
          username: u.email || `TorBox #${u.id || ""}`,
          premium: Number(u.plan || 0) > 0,
          expiresAt: u.premium_expires_at || null,
        };
      }
    } catch (err) {
      return {
        connected: false,
        provider,
        error: sanitizeSecrets(err.message),
      };
    }

    return { connected: false, provider: "", username: "", premium: false, expiresAt: null };
  }

  /**
   * Liste les fichiers/torrents présents dans votre cloud Debrid personnel.
   */
  async listCloudItems(query = "") {
    const { provider, apiKey } = this._requireCreds();
    const q = String(query || "").trim().toLowerCase();
    let items = [];

    if (provider === "realdebrid") {
      const list = await fetchJson(`${RD_API}/torrents?limit=60`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      items = (Array.isArray(list) ? list : []).map((t) => ({
        id: String(t.id),
        provider: "realdebrid",
        name: t.filename || "Sans titre",
        status: t.status || "unknown",
        ready: t.status === "downloaded",
        progress: Number(t.progress ?? 0),
        sizeBytes: Number(t.bytes || 0),
        sizeText: formatBytes(t.bytes || 0),
        addedAt: t.added || null,
        links: Array.isArray(t.links) ? t.links : [],
        files: [],
      }));
    } else if (provider === "alldebrid") {
      const res = await fetchJson(`${AD_API}/magnet/status?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}`);
      if (res?.status !== "success") {
        throw new Error(res?.error?.message || "Erreur lecture cloud AllDebrid.");
      }
      const raw = res.data?.magnets;
      const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
      items = list.slice(0, 60).map((m) => {
        const files = (m.links || []).map((l, idx) => ({
          fileId: String(idx),
          name: l.filename || `Fichier ${idx + 1}`,
          sizeBytes: Number(l.size || 0),
          sizeText: formatBytes(l.size || 0),
          linkUrl: l.link || "",
          isVideo: VIDEO_EXT_RE.test(l.filename || ""),
        }));
        const ready = m.statusCode === 4 || String(m.status || "").toLowerCase() === "ready";
        const pct = m.size > 0 ? Math.min(100, Math.round(((m.downloaded || 0) / m.size) * 100)) : ready ? 100 : 0;
        return {
          id: String(m.id),
          provider: "alldebrid",
          name: m.filename || "Sans titre",
          status: m.status || "unknown",
          ready,
          progress: ready ? 100 : pct,
          sizeBytes: Number(m.size || 0),
          sizeText: formatBytes(m.size || 0),
          addedAt: m.uploadDate ? new Date(Number(m.uploadDate) * 1000).toISOString() : null,
          links: files.map((f) => f.linkUrl).filter(Boolean),
          files,
        };
      });
    } else if (provider === "torbox") {
      const res = await fetchJson(`${TB_API}/torrents/mylist?bypass_cache=true`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res?.success) {
        throw new Error(res?.detail || "Erreur lecture cloud TorBox.");
      }
      const list = Array.isArray(res.data) ? res.data : [];
      items = list.slice(0, 60).map((t) => {
        const files = (t.files || []).map((f) => ({
          fileId: String(f.id),
          name: f.short_name || f.name || `Fichier ${f.id}`,
          sizeBytes: Number(f.size || 0),
          sizeText: formatBytes(f.size || 0),
          isVideo: VIDEO_EXT_RE.test(f.short_name || f.name || ""),
        }));
        const ready = Boolean(t.download_present || t.download_finished || Number(t.progress || 0) >= 1);
        return {
          id: String(t.id),
          provider: "torbox",
          name: t.name || "Sans titre",
          status: t.download_state || (ready ? "ready" : "downloading"),
          ready,
          progress: Math.min(100, Math.round((Number(t.progress || 0) <= 1 ? Number(t.progress || 0) * 100 : Number(t.progress || 0)))),
          sizeBytes: Number(t.size || 0),
          sizeText: formatBytes(t.size || 0),
          addedAt: t.created_at || null,
          links: [],
          files,
        };
      });
    }

    if (q) {
      items = items.filter(
        (it) =>
          it.name.toLowerCase().includes(q) ||
          (it.files || []).some((f) => f.name.toLowerCase().includes(q))
      );
    }

    return items;
  }

  /**
   * Ajoute un lien magnet fourni par l'utilisateur dans son cloud Debrid personnel.
   * Si le torrent est déjà en cache sur les serveurs du débrideur, il est prêt quasi instantanément.
   */
  async addMagnet(magnetUri) {
    const { provider, apiKey } = this._requireCreds();
    const magnet = String(magnetUri || "").trim();
    if (!/^magnet:\?/i.test(magnet)) {
      throw new Error("Lien magnet invalide (doit commencer par magnet:?xt=...).");
    }

    if (provider === "realdebrid") {
      const form = new URLSearchParams({ magnet });
      const added = await fetchJson(`${RD_API}/torrents/addMagnet`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      const torrentId = String(added.id);

      // Récupère la liste des fichiers pour sélectionner automatiquement les fichiers vidéo/audio
      const info = await fetchJson(`${RD_API}/torrents/info/${encodeURIComponent(torrentId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      const files = Array.isArray(info.files) ? info.files : [];
      const mediaFiles = files.filter((f) => VIDEO_EXT_RE.test(f.path || "") || AUDIO_EXT_RE.test(f.path || ""));
      const chosenIds =
        mediaFiles.length > 0 ? mediaFiles.map((f) => f.id).join(",") : "all";

      await fetchJson(`${RD_API}/torrents/selectFiles/${encodeURIComponent(torrentId)}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ files: chosenIds }).toString(),
      });

      const updated = await fetchJson(`${RD_API}/torrents/info/${encodeURIComponent(torrentId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });

      return {
        id: torrentId,
        provider: "realdebrid",
        name: updated.filename || "Magnet ajouté",
        status: updated.status || "queued",
        ready: updated.status === "downloaded",
        progress: Number(updated.progress ?? 0),
        links: Array.isArray(updated.links) ? updated.links : [],
      };
    }

    if (provider === "alldebrid") {
      const form = new URLSearchParams();
      form.append("magnets[]", magnet);
      const res = await fetchJson(`${AD_API}/magnet/upload?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (res?.status !== "success") {
        throw new Error(res?.error?.message || "Impossible d'ajouter le magnet sur AllDebrid.");
      }
      const m = res.data?.magnets?.[0];
      if (!m || m.error) {
        throw new Error(m?.error?.message || "Magnet refusé par AllDebrid.");
      }
      return {
        id: String(m.id),
        provider: "alldebrid",
        name: m.name || "Magnet ajouté",
        status: m.ready ? "Ready" : "Downloading",
        ready: Boolean(m.ready),
        progress: m.ready ? 100 : 0,
        links: [],
      };
    }

    if (provider === "torbox") {
      const form = new FormData();
      form.append("magnet", magnet);
      form.append("seed", "1");
      form.append("allow_zip", "false");
      const res = await fetchJson(`${TB_API}/torrents/createtorrent`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      });
      if (!res?.success) {
        throw new Error(res?.detail || "Impossible d'ajouter le magnet sur TorBox.");
      }
      const d = res.data || {};
      return {
        id: String(d.torrent_id || d.id || ""),
        provider: "torbox",
        name: d.name || "Magnet ajouté sur TorBox",
        status: res.detail || "queued",
        ready: /cached/i.test(String(res.detail || "")),
        progress: /cached/i.test(String(res.detail || "")) ? 100 : 0,
        links: [],
      };
    }

    throw new Error("Fournisseur débrideur non supporté.");
  }

  /**
   * Débloque un fichier du cloud Debrid (ou un lien direct) en URL HTTPS streamable pour FFmpeg VOD.
   */
  async resolvePlayableStream({ torrentId = "", fileId = "", linkUrl = "", title = "" } = {}) {
    const { provider, apiKey } = this._requireCreds();

    if (provider === "realdebrid") {
      let targetLink = String(linkUrl || "").trim();
      let resolvedName = title;

      if (!targetLink && torrentId) {
        const info = await fetchJson(`${RD_API}/torrents/info/${encodeURIComponent(torrentId)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (info.status !== "downloaded" || !Array.isArray(info.links) || info.links.length === 0) {
          throw new Error(
            `Ce fichier n'est pas encore prêt sur Real-Debrid (statut : ${info.status || "en cours"}, ${info.progress ?? 0}%).`
          );
        }
        // Si plusieurs liens, choisit le plus gros fichier vidéo sélectionné (ou l'index demandé)
        const selectedFiles = (info.files || []).filter((f) => f.selected === 1);
        let linkIdx = Number.isInteger(Number(fileId)) && fileId !== "" ? Number(fileId) : -1;
        if (linkIdx < 0 || linkIdx >= info.links.length) {
          if (selectedFiles.length === info.links.length) {
            let bestIdx = 0;
            let bestSize = -1;
            selectedFiles.forEach((f, idx) => {
              const score = (VIDEO_EXT_RE.test(f.path || "") ? 10 : 1) * (Number(f.bytes) || 0);
              if (score > bestSize) {
                bestSize = score;
                bestIdx = idx;
              }
            });
            linkIdx = bestIdx;
          } else {
            linkIdx = 0;
          }
        }
        targetLink = info.links[linkIdx] || info.links[0];
        resolvedName = resolvedName || selectedFiles[linkIdx]?.path?.split("/").pop() || info.filename;
      }

      if (!targetLink) {
        throw new Error("Aucun lien à débrider.");
      }

      const unlocked = await fetchJson(`${RD_API}/unrestrict/link`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ link: targetLink }).toString(),
      });

      if (!unlocked?.download) {
        throw new Error("Real-Debrid n'a pas renvoyé d'URL de lecture directe.");
      }

      return {
        id: `debrid-rd-${torrentId || Date.now()}`,
        type: "vod",
        provider: "debrid",
        name: unlocked.filename || resolvedName || "Flux Real-Debrid",
        group: "Cloud Real-Debrid",
        logo: "",
        url: unlocked.download,
        sourceUrl: targetLink,
        isLive: false,
        headers: {},
      };
    }

    if (provider === "alldebrid") {
      let targetLink = String(linkUrl || "").trim();
      let resolvedName = title;

      if (!targetLink && torrentId) {
        const res = await fetchJson(
          `${AD_API}/magnet/status?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}&id=${encodeURIComponent(torrentId)}`
        );
        const m = res?.data?.magnets;
        const links = m?.links || [];
        if (!links.length) {
          throw new Error(`Ce torrent n'est pas encore prêt sur AllDebrid (statut : ${m?.status || "en cours"}).`);
        }
        let chosen = links[Number(fileId)];
        if (!chosen) {
          // Prend le plus gros fichier vidéo
          chosen = [...links].sort((a, b) => {
            const sa = (VIDEO_EXT_RE.test(a.filename || "") ? 10 : 1) * (Number(a.size) || 0);
            const sb = (VIDEO_EXT_RE.test(b.filename || "") ? 10 : 1) * (Number(b.size) || 0);
            return sb - sa;
          })[0];
        }
        targetLink = chosen.link;
        resolvedName = resolvedName || chosen.filename || m.filename;
      }

      if (!targetLink) throw new Error("Aucun lien à débrider.");

      const unlocked = await fetchJson(
        `${AD_API}/link/unlock?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}&link=${encodeURIComponent(targetLink)}`
      );
      if (unlocked?.status !== "success" || !unlocked.data?.link) {
        throw new Error(unlocked?.error?.message || "Impossible de débloquer le lien AllDebrid.");
      }

      return {
        id: `debrid-ad-${torrentId || Date.now()}`,
        type: "vod",
        provider: "debrid",
        name: unlocked.data.filename || resolvedName || "Flux AllDebrid",
        group: "Cloud AllDebrid",
        logo: "",
        url: unlocked.data.link,
        sourceUrl: targetLink,
        isLive: false,
        headers: {},
      };
    }

    if (provider === "torbox") {
      if (!torrentId) {
        throw new Error("Identifiant de torrent TorBox manquant.");
      }
      const list = await this.listCloudItems();
      const item = list.find((t) => String(t.id) === String(torrentId));
      let chosenFileId = fileId;
      let resolvedName = title || item?.name || "Flux TorBox";

      if (!chosenFileId && item?.files?.length) {
        const best = [...item.files].sort((a, b) => {
          const sa = (a.isVideo ? 10 : 1) * (a.sizeBytes || 0);
          const sb = (b.isVideo ? 10 : 1) * (b.sizeBytes || 0);
          return sb - sa;
        })[0];
        chosenFileId = best.fileId;
        resolvedName = title || best.name || resolvedName;
      }

      const params = new URLSearchParams({
        token: apiKey,
        torrent_id: String(torrentId),
      });
      if (chosenFileId) params.set("file_id", String(chosenFileId));

      const res = await fetchJson(`${TB_API}/torrents/requestdl?${params.toString()}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res?.success || !res.data) {
        throw new Error(res?.detail || "Impossible d'obtenir le lien direct TorBox.");
      }

      return {
        id: `debrid-tb-${torrentId}-${chosenFileId || 0}`,
        type: "vod",
        provider: "debrid",
        name: resolvedName,
        group: "Cloud TorBox",
        logo: "",
        url: String(res.data),
        sourceUrl: "",
        isLive: false,
        headers: {},
      };
    }

    throw new Error("Fournisseur débrideur non supporté.");
  }

  async deleteCloudItem(torrentId) {
    const { provider, apiKey } = this._requireCreds();
    const id = String(torrentId || "").trim();
    if (!id) throw new Error("ID manquant.");

    if (provider === "realdebrid") {
      await fetch(`${RD_API}/torrents/delete/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      return { ok: true };
    }

    if (provider === "alldebrid") {
      await fetchJson(
        `${AD_API}/magnet/delete?agent=${AD_AGENT}&apikey=${encodeURIComponent(apiKey)}&id=${encodeURIComponent(id)}`
      );
      return { ok: true };
    }

    if (provider === "torbox") {
      await fetchJson(`${TB_API}/torrents/controltorrent`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ torrent_id: Number(id) || id, operation: "delete" }),
      });
      return { ok: true };
    }

    throw new Error("Fournisseur débrideur non supporté.");
  }
}

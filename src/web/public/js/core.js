/* État global, sélecteur DOM, formatage, toast, API & écran de connexion */

export const state = {
  bot: null,
  status: null,
  voice: { ownerVoice: null, channels: [] },
  selectedVoiceMode: "owner", // "owner" | "custom"
  selectedVoiceTarget: null, // { guildId, channelId }
  subscription: null,
  counts: { live: 0, vod: 0, series: 0 },
  favorites: new Set(),
  history: [],
  queue: [],
  automation: {
    sleepTimer: { active: false, mode: "off", endsAt: null, minutes: 0 },
    emptyStop: { active: false, endsAt: null, viewerCount: 0 },
    schedules: [],
  },
  auth: { enabled: false, username: "admin", hasPassword: false },
  iptvProfiles: [],
  savedPlaylists: [],
  quickDeck: [],
  recorder: { recording: false },
  mediaAccounts: { twitchLinked: false, youtubeLinked: false, deezerLinked: false, debridProvider: "", debridLinked: false },
  mediaFavorites: { twitch: [], youtube: [], kick: [] },
  twitch: { view: "browse", q: "", category: "", loaded: false },
  kick: { view: "browse", q: "", category: "", lang: "fr", loaded: false },
  clips: { loaded: false },
  local: { q: "", folder: "", loaded: false },
  youtube: { view: "browse", q: "", loaded: false },
  music: { provider: "ytmusic", view: "browse", q: "", loaded: false, modalTracks: [] },
  radio: { q: "", category: "", loaded: false },
  arte: { q: "", category: "home", loaded: false },
  debrid: { q: "", loaded: false },
  anime: {
    source: "iptv",
    q: "",
    kind: "all",
    lang: "all",
    includeAnimation: false,
    category: "",
    favoritesOnly: false,
    offset: 0,
    limit: 60,
    items: [],
    total: 0,
    hasMore: false,
    categories: [],
    ytChannel: "adn",
    officialQ: "",
    loaded: false,
  },
  mutedPrevVolume: 100,
  sseSource: null,
  accessList: [],
  settings: null,
  events: [],
  logs: [],
  catalog: {
    type: "live",
    q: "",
    category: "",
    favoritesOnly: false,
    offset: 0,
    limit: 60,
    items: [],
    total: 0,
    hasMore: false,
    categories: [],
    loading: false,
  },
  uptimeTimer: null,
  seriesModalData: null,
  epgModalChannel: null,
  isSeekingVod: false,
};

export const $ = (id) => document.getElementById(id);


export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatNumber(n) {
  return Number(n || 0).toLocaleString("fr-FR");
}

export function formatUptime(ms) {
  if (!ms || ms < 0) return "00:00:00";
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
}

export function formatFrenchDate(iso) {
  if (!iso) return "Illimitée / N/A";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "N/A";
  return d.toLocaleDateString("fr-FR", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeTime(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 15) return "à l'instant";
  if (diffSec < 60) return `il y a ${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `il y a ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `il y a ${h} h`;
  return `il y a ${Math.floor(h / 24)} j`;
}

export function formatDurationShort(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  if (sec < 60) return sec > 0 ? `${sec} s` : "0 min";
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} h ${String(remMin).padStart(2, "0")}` : `${hrs} h`;
}

export function getMonogram(name) {
  const words = String(name || "TV")
    .replace(/[^a-zA-Z0-9\s+]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "TV";
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function showToast(message, type = "info") {
  const stack = $("toastStack");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

export async function copyToClipboard(text, successMsg = "Copié !") {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    showToast(successMsg, "success");
  } catch {
    showToast("Impossible de copier automatiquement.", "error");
  }
}

export async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired && path !== "/api/auth/login") {
    showLoginScreen();
    throw new Error("Session expirée. Veuillez vous reconnecter.");
  }
  if (!res.ok) {
    throw new Error(data.error || `Erreur HTTP ${res.status}`);
  }
  return data;
}

export function showLoginScreen(errorMsg = "") {
  if (state.sseSource) {
    try {
      state.sseSource.close();
    } catch {
      // ignore
    }
    state.sseSource = null;
  }
  document.body.classList.add("auth-locked");
  $("loginScreen").classList.remove("hidden");
  const errEl = $("loginError");
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.classList.remove("hidden");
  } else {
    errEl.classList.add("hidden");
  }
  setTimeout(() => $("loginUsername")?.focus(), 50);
}

export function hideLoginScreen() {
  document.body.classList.remove("auth-locked");
  $("loginScreen").classList.add("hidden");
  $("loginError").classList.add("hidden");
  $("loginPassword").value = "";
}

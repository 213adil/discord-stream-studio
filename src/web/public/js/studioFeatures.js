/* Aperçu live, Enregistreur/Clip MP4, Stream Deck Web (Quick Deck) & Thèmes visuels */
import {
  state,
  $,
  escapeHtml,
  formatUptime,
  showToast,
  api,
} from "./core.js?v=20261124b";
import {
  renderNowPlaying,
  handlePlayMedia,
  handlePlayCustomUrl,
} from "./playbackRender.js?v=20261124b";
import { handlePlayPlatformMedia } from "./mediaFeeds.js?v=20261124b";

// ===================== THÈMES VISUELS =====================

const VALID_THEMES = ["default", "oled", "cinema", "neon"];

export function applyUiTheme(themeName, { persistLocal = true } = {}) {
  const theme = VALID_THEMES.includes(themeName) ? themeName : "default";
  if (theme === "default") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }
  if (persistLocal) {
    try {
      localStorage.setItem("iptv_ui_theme", theme);
    } catch {
      // ignore
    }
  }
  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themePick === theme);
  });
  const sel = $("setUiTheme");
  if (sel) sel.value = theme;
}

export function initSavedUiTheme() {
  try {
    const saved = localStorage.getItem("iptv_ui_theme");
    if (saved && VALID_THEMES.includes(saved)) {
      applyUiTheme(saved, { persistLocal: false });
    }
  } catch {
    // ignore
  }
}

// ===================== APERÇU LIVE (NOW PLAYING PREVIEW) =====================

let previewTimer = null;
let previewOpen = false;
let previewBusy = false;

export function stopLivePreview() {
  previewOpen = false;
  if (previewTimer) {
    clearInterval(previewTimer);
    previewTimer = null;
  }
  $("npPreviewBox")?.classList.add("hidden");
  $("togglePreviewBtn")?.classList.remove("active");
}

export async function refreshLivePreview({ force = false } = {}) {
  if (!previewOpen || previewBusy) return;
  const st = state.status;
  if (!st?.channel || !["running", "paused", "starting"].includes(st.status)) {
    stopLivePreview();
    return;
  }
  previewBusy = true;
  const statusEl = $("npPreviewStatus");
  if (statusEl) statusEl.textContent = "Capture en cours…";

  try {
    const url = `/api/preview.jpg?t=${Date.now()}${force ? "&force=1" : ""}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const img = $("npPreviewImg");
    if (img) {
      const prevUrl = img.dataset.blobUrl;
      const nextUrl = URL.createObjectURL(blob);
      img.src = nextUrl;
      img.dataset.blobUrl = nextUrl;
      if (prevUrl) URL.revokeObjectURL(prevUrl);
    }
    if (statusEl) {
      statusEl.textContent = `Mis à jour à ${new Date().toLocaleTimeString("fr-FR")}`;
    }
  } catch {
    if (statusEl) statusEl.textContent = "Aperçu indisponible sur ce flux";
  } finally {
    previewBusy = false;
  }
}

export function toggleLivePreview() {
  if (previewOpen) {
    stopLivePreview();
    return;
  }
  previewOpen = true;
  $("npPreviewBox")?.classList.remove("hidden");
  $("togglePreviewBtn")?.classList.add("active");
  refreshLivePreview({ force: true });
  previewTimer = setInterval(() => refreshLivePreview({ force: false }), 4500);
}

// ===================== ENREGISTREUR & CLIP MP4 =====================

export function renderRecorderState() {
  const rec = state.recorder || { recording: false };
  const recBtn = $("recToggleBtn");
  const clipBtn = $("recClipBtn");
  if (!recBtn) return;

  if (rec.recording) {
    const elapsed = formatUptime((rec.elapsedSec || 0) * 1000).slice(3);
    recBtn.classList.add("btn-rec-active");
    recBtn.textContent = rec.isClip ? `⏹ Stop Clip (${elapsed})` : `⏹ Stop Rec (${elapsed})`;
    if (clipBtn) clipBtn.disabled = true;
  } else {
    recBtn.classList.remove("btn-rec-active");
    recBtn.textContent = "⏺ Rec";
    if (clipBtn) clipBtn.disabled = false;
  }
}

export async function handleToggleRecording() {
  const rec = state.recorder || { recording: false };
  try {
    if (rec.recording) {
      const data = await api("/api/recorder/stop", { method: "POST" });
      state.recorder = data.status || { recording: false };
      renderRecorderState();
      showToast(`Enregistrement sauvegardé (${data.fileName || "MP4"}) dans Vidéothèque locale`, "success");
    } else {
      const data = await api("/api/recorder/start", { method: "POST", body: JSON.stringify({}) });
      state.recorder = data.recorder;
      renderRecorderState();
      showToast("Enregistrement MP4 démarré !", "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function handleQuickClip(durationSec = 30) {
  try {
    const data = await api("/api/recorder/clip", {
      method: "POST",
      body: JSON.stringify({ durationSec }),
    });
    state.recorder = data.recorder;
    renderRecorderState();
    showToast(`Clip ${durationSec}s en cours de capture → Vidéothèque locale`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ===================== STREAM DECK WEB (QUICK DECK) =====================

const DEFAULT_QUICK_ACTIONS = [
  { id: "act-pause", label: "Pause / Entracte", icon: "⏸", color: "#9a7dff", kind: "action", payload: { action: "pauseToggle" }, builtin: true },
  { id: "act-mute", label: "Muet / Son", icon: "🔇", color: "#06b6d4", kind: "action", payload: { action: "muteToggle" }, builtin: true },
  { id: "act-clip", label: "Clip 30s", icon: "✂️", color: "#f59e0b", kind: "action", payload: { action: "clip30" }, builtin: true },
  { id: "act-stop", label: "Arrêter", icon: "⏹", color: "#ef4444", kind: "action", payload: { action: "stop" }, builtin: true },
];

export async function executeQuickDeckItem(item) {
  try {
    if (item.kind === "action") {
      const act = item.payload?.action;
      if (act === "pauseToggle") {
        const isPaused = state.status?.status === "paused";
        const data = await api(isPaused ? "/api/resume" : "/api/pause", { method: "POST", body: "{}" });
        state.status = data.status;
        renderNowPlaying();
        showToast(isPaused ? "Lecture reprise" : "Entracte / Pause activé", "success");
      } else if (act === "muteToggle") {
        const curVol = state.status?.volume ?? 100;
        const nextVol = curVol > 0 ? 0 : state.mutedPrevVolume || 100;
        if (curVol > 0) state.mutedPrevVolume = curVol;
        const data = await api("/api/volume", { method: "POST", body: JSON.stringify({ volume: nextVol }) });
        state.status = data.status;
        renderNowPlaying();
        showToast(nextVol === 0 ? "Son coupé" : `Volume ${nextVol}%`, "info");
      } else if (act === "clip30") {
        await handleQuickClip(30);
      } else if (act === "stop") {
        const data = await api("/api/stop", { method: "POST" });
        state.status = data.status;
        renderNowPlaying();
        showToast("Stream arrêté", "info");
      }
      return;
    }

    if (item.kind === "iptv") {
      await handlePlayMedia({
        type: item.payload?.type || "live",
        id: item.payload?.id,
        name: item.label,
      });
    } else if (item.kind === "url") {
      await handlePlayCustomUrl({ url: item.payload?.url, title: item.label });
    } else if (item.kind === "platform") {
      await handlePlayPlatformMedia({
        platform: item.payload?.platform,
        target: item.payload?.target || "",
        station: item.payload?.station || null,
        track: item.payload?.track || null,
        label: item.label,
      });
    } else if (item.kind === "playlist") {
      const body = { id: item.payload?.playlistId };
      if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
        body.guildId = state.selectedVoiceTarget.guildId;
        body.channelId = state.selectedVoiceTarget.channelId;
      }
      const data = await api(`/api/playlists/${encodeURIComponent(item.payload?.playlistId)}/play`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      state.status = data.status;
      renderNowPlaying();
      showToast(`Playlist "${item.label}" lancée`, "success");
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function pinCurrentStreamToDeck() {
  const ch = state.status?.channel;
  if (!ch) {
    showToast("Lance d'abord une chaîne, radio ou vidéo pour l'épingler au Deck.", "info");
    return;
  }

  let kind = "url";
  let payload = { url: ch.sourceUrl || "" };
  let icon = "📺";
  let color = "#6d6af8";

  if (["live", "vod", "series"].includes(ch.type) && !ch.provider) {
    kind = "iptv";
    payload = { type: ch.type, id: ch.id };
    icon = ch.type === "live" ? "📡" : "🎬";
    color = "#10b981";
  } else if (ch.provider === "twitch") {
    kind = "platform";
    payload = { platform: "twitch", target: ch.sourceUrl || ch.name };
    icon = "🟣";
    color = "#9146ff";
  } else if (ch.provider === "kick") {
    kind = "platform";
    payload = { platform: "kick", target: ch.sourceUrl || ch.name };
    icon = "🟢";
    color = "#53fc18";
  } else if (ch.provider === "radio") {
    kind = "platform";
    payload = { platform: "radio", station: { id: ch.id, name: ch.name, url: ch.sourceUrl || "", favicon: ch.logo } };
    icon = "📻";
    color = "#06b6d4";
  } else if (ch.type === "youtube") {
    kind = "platform";
    payload = { platform: "youtube", target: ch.sourceUrl || ch.id };
    icon = "▶️";
    color = "#ef4444";
  }

  try {
    const data = await api("/api/quick-deck", {
      method: "POST",
      body: JSON.stringify({
        label: ch.name.slice(0, 32),
        icon,
        color,
        kind,
        payload,
      }),
    });
    state.quickDeck = data.quickDeck || [];
    renderQuickDeck();
    showToast(`"${ch.name}" épinglé au Stream Deck !`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

export function renderQuickDeck() {
  const grid = $("quickDeckGrid");
  if (!grid) return;

  const customItems = Array.isArray(state.quickDeck) ? state.quickDeck : [];
  const allItems = [...customItems, ...DEFAULT_QUICK_ACTIONS];

  grid.innerHTML = allItems
    .map(
      (item) => {
        const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(String(item.color || "").trim())
          ? String(item.color).trim()
          : "#6d6af8";
        return `
      <div class="deck-btn" style="--deck-accent:${safeColor}" data-deck-id="${escapeHtml(item.id)}" role="button" tabindex="0">
        <span class="deck-btn-icon">${escapeHtml(item.icon || "⚡")}</span>
        <span class="deck-btn-label">${escapeHtml(item.label)}</span>
        ${
          !item.builtin
            ? `<button type="button" class="deck-btn-del" data-deck-del="${escapeHtml(item.id)}" title="Retirer du Deck">✕</button>`
            : ""
        }
      </div>`;
      }
    )
    .join("");

  grid.querySelectorAll(".deck-btn").forEach((el) => {
    const item = allItems.find((x) => x.id === el.dataset.deckId);
    if (!item) return;
    el.addEventListener("click", (ev) => {
      const delBtn = ev.target.closest("[data-deck-del]");
      if (delBtn) {
        ev.stopPropagation();
        api(`/api/quick-deck/${encodeURIComponent(delBtn.dataset.deckDel)}`, { method: "DELETE" })
          .then((res) => {
            state.quickDeck = res.quickDeck || [];
            renderQuickDeck();
            showToast("Raccourci retiré du Deck", "info");
          })
          .catch((e) => showToast(e.message, "error"));
        return;
      }
      executeQuickDeckItem(item);
    });
  });
}

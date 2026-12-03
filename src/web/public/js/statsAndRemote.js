/* Dashboard Statistiques « Wrapped » & Télécommande Wi-Fi + QR Code */
import {
  state,
  $,
  escapeHtml,
  formatNumber,
  formatDurationShort,
  getMonogram,
  showToast,
  copyToClipboard,
  api,
} from "./core.js?v=20261124b";

const STATS_PLATFORM_LABELS = {
  live: "📺 Live TV",
  vod: "🎬 Films VOD",
  series: "🎞 Séries & Animes",
  music: "🎵 Musique",
  radio: "📻 Radios FM",
  twitch: "🟣 Twitch",
  kick: "🟢 Kick",
  youtube: "▶ YouTube",
  arte: "🎬 ARTE.tv",
  francetv: "🇫🇷 France.tv",
  clips: "📱 Clips",
  debrid: "☁️ Cloud Debrid",
  local: "📁 Vidéothèque locale",
  custom: "🔗 URL directe",
};


export async function loadStatsDashboard() {
  try {
    const data = await api("/api/stats");
    renderStatsDashboard(data);
  } catch (err) {
    showToast(`Stats : ${err.message}`, "error");
  }
}

export function renderStatsDashboard(data) {
  if (!data) return;
  $("statTotalTime").textContent = formatDurationShort(data.totalSeconds || 0);
  $("statTotalPlays").textContent = formatNumber(data.totalPlays || 0);

  const topPlat = data.platforms?.[0];
  $("statTopPlatform").textContent = topPlat
    ? STATS_PLATFORM_LABELS[topPlat.platform] || topPlat.platform
    : "—";

  const uniqueKeys = new Set([
    ...(data.topOverall || []).map((x) => x.key),
    ...(data.topMusic || []).map((x) => x.key),
    ...(data.topVideo || []).map((x) => x.key),
  ]);
  $("statUniqueCount").textContent = formatNumber(uniqueKeys.size);

  if (data.sinceIso) {
    const sinceDate = new Date(data.sinceIso).toLocaleDateString("fr-FR", {
      day: "2-digit",
      month: "long",
      year: "numeric",
    });
    $("statSinceLabel").textContent = `Statistiques cumulées depuis le ${sinceDate}.`;
  }

  // Graphique 14 jours (100% HTML/CSS)
  const dailyEl = $("statsDailyChart");
  const days = Array.isArray(data.daily14) ? data.daily14 : [];
  const maxDaySec = Math.max(60, ...days.map((d) => Number(d.seconds || 0)));
  if (days.length === 0) {
    dailyEl.innerHTML = `<div class="muted-text">Aucune donnée pour le moment.</div>`;
  } else {
    dailyEl.innerHTML = days
      .map((d) => {
        const sec = Number(d.seconds || 0);
        const pct = sec > 0 ? Math.max(5, Math.round((sec / maxDaySec) * 100)) : 2;
        const tip = `${d.label} : ${formatDurationShort(sec)}`;
        return `
          <div class="stats-bar-col" title="${escapeHtml(tip)}">
            <span class="stats-bar-val">${sec >= 60 ? escapeHtml(formatDurationShort(sec)) : ""}</span>
            <div class="stats-bar-track">
              <div class="stats-bar-fill" style="height:${pct}%;opacity:${sec > 0 ? 1 : 0.2}"></div>
            </div>
            <span class="stats-bar-label">${escapeHtml(d.label)}</span>
          </div>
        `;
      })
      .join("");
  }

  // Plateformes
  const platEl = $("statsPlatformsList");
  const platforms = Array.isArray(data.platforms) ? data.platforms : [];
  const totalSec = Math.max(1, platforms.reduce((s, p) => s + (p.seconds || 0), 0));
  if (platforms.length === 0) {
    platEl.innerHTML = `<div class="muted-text">Lance un stream ou une musique pour alimenter tes statistiques !</div>`;
  } else {
    platEl.innerHTML = platforms
      .map((p) => {
        const pct = Math.max(4, Math.round(((p.seconds || 0) / totalSec) * 100));
        const label = STATS_PLATFORM_LABELS[p.platform] || p.platform;
        return `
          <div class="stats-platform-row">
            <div class="stats-platform-head">
              <span class="stats-platform-name">${escapeHtml(label)}</span>
              <span class="stats-platform-meta">${escapeHtml(formatDurationShort(p.seconds))} · ${formatNumber(p.plays)} lanc. (${pct}%)</span>
            </div>
            <div class="stats-platform-bar">
              <div class="stats-platform-bar-fill" style="width:${pct}%"></div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Top listes (Musique & Vidéo)
  const renderTopList = (containerId, list, emptyMsg) => {
    const el = $(containerId);
    if (!Array.isArray(list) || list.length === 0) {
      el.innerHTML = `<div class="muted-text">${escapeHtml(emptyMsg)}</div>`;
      return;
    }
    el.innerHTML = list
      .map((item, idx) => {
        const thumb = item.logo
          ? `<img src="${escapeHtml(item.logo)}" loading="lazy" alt="" onerror="this.remove();" />`
          : escapeHtml(getMonogram(item.name));
        const platLabel = STATS_PLATFORM_LABELS[item.platform] || item.platform;
        return `
          <div class="stats-top-row">
            <span class="stats-rank">#${idx + 1}</span>
            <div class="stats-top-thumb">${thumb}</div>
            <div class="stats-top-info">
              <div class="stats-top-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
              <div class="stats-top-sub">${escapeHtml(platLabel)}${item.group ? ` · ${escapeHtml(item.group)}` : ""}</div>
            </div>
            <div class="stats-top-metric">
              <div>${escapeHtml(formatDurationShort(item.seconds))}</div>
              <div class="muted-text">${formatNumber(item.plays)}×</div>
            </div>
          </div>
        `;
      })
      .join("");
  };

  renderTopList("statsTopMusic", data.topMusic, "Aucune écoute musicale enregistrée.");
  renderTopList("statsTopVideo", data.topVideo, "Aucun visionnage vidéo enregistré.");
}

export async function loadRemoteAccessCard() {
  try {
    const info = await api("/api/network/remote");
    renderRemoteAccessCard(info);
  } catch (err) {
    showToast(`Télécommande Wi-Fi : ${err.message}`, "error");
  }
}

export function renderRemoteAccessCard(info) {
  if (!info) return;
  $("setLanAccessEnabled").checked = Boolean(info.lanEnabled);
  $("remotePrimaryUrl").value = info.primaryUrl || "";
  $("remoteFirewallCmd").textContent = info.firewallCmd || "";

  const qrBox = $("remoteQrBox");
  qrBox.innerHTML = info.qrSvg || `<span class="muted-text">QR indisponible</span>`;
  qrBox.classList.toggle("inactive", !info.lanEnabled);

  const bindBadge = $("remoteBindBadge");
  bindBadge.textContent = info.lanEnabled
    ? `✅ Actif sur le Wi-Fi local (0.0.0.0:${info.port})`
    : `🔒 Local uniquement (${info.boundHost}:${info.port})`;
  bindBadge.classList.toggle("ok", Boolean(info.lanEnabled));
  bindBadge.classList.toggle("warn", !info.lanEnabled);

  const authWarn = $("remoteAuthWarn");
  if (info.authEnabled) {
    authWarn.textContent = "🔐 Protégé par mot de passe";
    authWarn.classList.add("ok");
    authWarn.classList.remove("warn");
  } else {
    authWarn.textContent = "⚠️ Sans mot de passe (recommandé sur Wi-Fi partagé)";
    authWarn.classList.add("warn");
    authWarn.classList.remove("ok");
  }

  const lanWrap = $("remoteLanUrls");
  const urls = Array.isArray(info.lanUrls) ? info.lanUrls : [];
  if (urls.length > 1) {
    lanWrap.innerHTML = urls
      .map(
        (u) =>
          `<button type="button" class="remote-lan-chip mono" data-lan-url="${escapeHtml(u.url)}" title="Cliquer pour copier (${escapeHtml(u.name)})">${escapeHtml(u.name)} · ${escapeHtml(u.ip)}</button>`
      )
      .join("");
    lanWrap.querySelectorAll("[data-lan-url]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("remotePrimaryUrl").value = btn.dataset.lanUrl;
        copyToClipboard(btn.dataset.lanUrl, `URL copiée : ${btn.dataset.lanUrl}`);
      });
    });
  } else if (urls.length === 1) {
    lanWrap.innerHTML = `<span class="muted-text">Interface détectée : <strong>${escapeHtml(urls[0].name)}</strong> (${escapeHtml(urls[0].ip)})</span>`;
  } else {
    lanWrap.innerHTML = `<span class="muted-text">Aucune IP Wi-Fi/Ethernet privée détectée.</span>`;
  }
}

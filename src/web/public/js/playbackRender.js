/* Rendu du lecteur Now Playing, file d'attente, automatisations, accès, paramètres et journal */
import {
  state,
  $,
  escapeHtml,
  formatNumber,
  formatUptime,
  formatFrenchDate,
  formatRelativeTime,
  getMonogram,
  showToast,
  api,
} from "./core.js?v=20261124b";

export function renderAuthSettings() {
  const a = state.auth || { enabled: false, username: "admin", hasPassword: false };
  $("setAuthEnabled").checked = Boolean(a.enabled);
  $("setAuthUsername").value = a.username || "admin";
  $("logoutBtn").classList.toggle("hidden", !a.enabled);
  $("ownerSubRole").textContent = a.enabled ? `Protégé · ${a.username}` : "Localhost · Propriétaire";
  $("authStatusHint").textContent = a.enabled
    ? `Protection active pour l'utilisateur « ${a.username} ». Laissez le mot de passe vide pour conserver l'actuel.`
    : "Protection désactivée (accès libre en localhost). Activez-la avant d'exposer le panel sur un VPS.";
}

export function renderBotHeader() {
  const bot = state.bot;
  if (!bot) return;

  $("botDisplayName").textContent = bot.displayName || bot.username;
  $("botHandle").textContent = `@${bot.username}`;
  $("botPrefixLabel").textContent = bot.prefix || "!";

  const onlineBadge = $("botOnlineBadge");
  const statusDot = $("botStatusDot");
  if (bot.online) {
    onlineBadge.classList.remove("offline");
    statusDot.classList.add("online");
    $("botOnlineText").textContent = "En ligne";
  } else {
    onlineBadge.classList.add("offline");
    statusDot.classList.remove("online");
    $("botOnlineText").textContent = "Connexion…";
  }

  if (bot.avatarUrl) {
    $("botAvatarImg").src = bot.avatarUrl;
    $("botAvatarImg").classList.remove("hidden");
    $("botAvatarFallback").classList.add("hidden");
  } else {
    $("botAvatarImg").classList.add("hidden");
    $("botAvatarFallback").classList.remove("hidden");
    $("botAvatarFallback").textContent = getMonogram(bot.displayName);
  }

  $("ownerName").textContent = bot.owner?.displayName || "Propriétaire";
  const ownerAv = $("ownerAvatar");
  if (bot.owner?.avatarUrl) {
    ownerAv.innerHTML = `<img src="${escapeHtml(bot.owner.avatarUrl)}" alt="Owner" />`;
  } else {
    ownerAv.textContent = getMonogram(bot.owner?.displayName || "OP");
  }
}

export function renderNowPlaying() {
  const st = state.status;
  const isActive = Boolean(
    st && st.channel && ["starting", "running", "reconnecting", "paused"].includes(st.status)
  );
  const isPaused = st?.status === "paused";

  $("nowPlayingEmpty").classList.toggle("hidden", isActive);
  $("nowPlayingActive").classList.toggle("hidden", !isActive);

  const mobBar = $("mobileRemoteBar");
  if (mobBar) {
    mobBar.classList.toggle("hidden", !isActive);
    document.body.classList.toggle("has-mobile-remote", isActive);
  }

  if (!isActive) return;

  $("npTitle").textContent = st.channel.name;
  $("npGroup").textContent = st.channel.group || "Live TV";
  $("npVoiceBadge").textContent = st.voice?.channelName
    ? `${st.voice.guildName} · ${st.voice.channelName}`
    : "Salon vocal";

  // Auto-50/60 FPS Sport & Gaming badge
  const fpsBadge = $("npSportFpsBadge");
  if (st.autoSportFpsApplied) {
    fpsBadge.textContent = `⚡ ${st.autoFpsLabel || "Auto 50 FPS"}`;
    fpsBadge.classList.remove("hidden");
  } else {
    fpsBadge.classList.add("hidden");
  }

  // Spectateurs détaillés (qui regarde le stream vs qui est juste dans le vocal)
  const aud = state.automation?.audience;
  const audLine = $("npAudienceLine");
  if (aud && st.voice?.channelId && aud.totalInVoice > 0) {
    $("npViewersBadge").textContent =
      aud.watchingCount > 0
        ? `👁️ ${aud.watchingCount} / 👥 ${aud.totalInVoice}`
        : `👥 ${aud.totalInVoice} dans le vocal`;
    $("npViewersBadge").classList.remove("hidden");

    const parts = [];
    if (aud.watchingCount > 0) {
      const names = aud.watchers.map((w) => w.name).slice(0, 6).join(", ");
      parts.push(`${aud.watchingCount} spectateur${aud.watchingCount > 1 ? "s" : ""} (${names})`);
    }
    if (aud.notWatchingCount > 0) {
      const names = aud.inVoiceOnly.map((w) => w.name).slice(0, 6).join(", ");
      parts.push(
        `${aud.notWatchingCount} dans le salon${aud.watchingCount > 0 ? " sans regarder" : ""} (${names})`
      );
    }
    audLine.textContent = `👥 ${parts.join(" · ")}`;
    audLine.classList.remove("hidden");
  } else {
    $("npViewersBadge").classList.add("hidden");
    audLine.classList.add("hidden");
  }
  renderTimerBadgeInNowPlaying();

  // Bouton boucle (Loop Mode)
  const loopBtn = $("queueLoopBtn");
  if (loopBtn) {
    const lm = st.loopMode || "off";
    loopBtn.classList.toggle("active", lm !== "off");
    loopBtn.textContent = lm === "one" ? "🔂" : "🔁";
    loopBtn.title =
      lm === "one"
        ? "Boucle : Répéter le titre en cours (cliquer pour désactiver)"
        : lm === "all"
          ? "Boucle : Répéter toute la file (cliquer pour répéter 1 titre)"
          : "Boucle : Désactivée (cliquer pour répéter la file)";
  }

  // Programme EPG live en cours
  const epgEl = $("npEpgText");
  if (st.epgNow?.title && !st.playback?.isVod) {
    epgEl.textContent = `📅 En cours : ${st.epgNow.title}${st.epgNow.progressPct ? ` (${st.epgNow.progressPct}%)` : ""}`;
    epgEl.classList.remove("hidden");
  } else {
    epgEl.classList.add("hidden");
  }

  // Boutons vidéo-uniquement (masqués en mode Audio Vocal sans partage d'écran)
  const isAudioOnly = Boolean(st.audioOnly);
  $("togglePreviewBtn")?.classList.toggle("hidden", isAudioOnly);
  $("recToggleBtn")?.classList.toggle("hidden", isAudioOnly);
  $("recClipBtn")?.classList.toggle("hidden", isAudioOnly);
  if (isAudioOnly) {
    $("npPreviewBox")?.classList.add("hidden");
  }

  // Boutons Pause/Entracte/Reprendre & Suivant
  const pb = st.playback || {};
  const isVod = Boolean(pb.isVod);
  const canPause = isVod || Boolean(st.pauseIntermissionScreen && !st.audioOnly);
  $("pauseResumeBtn").classList.toggle("hidden", !canPause);
  $("pauseResumeLabel").textContent = isPaused
    ? "▶ Reprendre"
    : isVod
      ? "⏸ Pause"
      : "⏸ Entracte";

  const hasNext = state.queue.length > 0 || Boolean(pb.hasNextEpisode);
  $("nextMediaBtn").classList.toggle("hidden", !hasNext);
  $("prevEpBtn").classList.toggle("hidden", !pb.hasPrevEpisode);
  $("nextEpBtn").classList.toggle("hidden", !pb.hasNextEpisode);

  // Barre VOD (Seek + Pistes Audio/Sous-titres)
  $("npVodBar").classList.toggle("hidden", !isVod);
  if (isVod) {
    const pos = Math.max(0, Math.floor(pb.positionSec || 0));
    const dur = Math.max(0, Math.floor(pb.durationSec || 0));
    $("vodPosLabel").textContent = formatUptime(pos * 1000);
    $("vodDurLabel").textContent = dur > 0 ? formatUptime(dur * 1000) : "--:--:--";
    const slider = $("vodSeekSlider");
    slider.max = String(dur > 0 ? dur : Math.max(pos + 60, 100));
    if (!state.isSeekingVod) {
      slider.value = String(pos);
    }

    // Pistes audio
    const audioSel = $("vodAudioSelect");
    const tracks = Array.isArray(pb.audioTracks) ? pb.audioTracks : [];
    if (tracks.length > 0) {
      audioSel.innerHTML = tracks
        .map(
          (t) =>
            `<option value="${t.index}" ${t.index === pb.selectedAudioIndex ? "selected" : ""}>🎧 ${escapeHtml(t.label)}</option>`
        )
        .join("");
      audioSel.classList.remove("hidden");
    } else {
      audioSel.classList.add("hidden");
    }

    // Sous-titres (bitmap supportés en incrustation instantanée)
    const subSel = $("vodSubSelect");
    const subs = (Array.isArray(pb.subtitleTracks) ? pb.subtitleTracks : []).filter((s) => s.isBitmap);
    if (subs.length > 0) {
      subSel.innerHTML =
        `<option value="-1" ${pb.selectedSubtitleIndex < 0 ? "selected" : ""}>💬 Sous-titres : Off</option>` +
        subs
          .map(
            (s) =>
              `<option value="${s.index}" ${s.index === pb.selectedSubtitleIndex ? "selected" : ""}>💬 ${escapeHtml(s.label)}</option>`
          )
          .join("");
      subSel.classList.remove("hidden");
    } else {
      subSel.classList.add("hidden");
    }
  }

  // Volume rapide & icône Muet
  const vol = st.volume ?? 100;
  $("quickVolumeSlider").value = String(vol);
  $("quickVolumeVal").textContent = `${vol}%`;
  const muteBtn = $("quickMuteBtn");
  if (muteBtn) muteBtn.textContent = vol === 0 ? "🔇" : "🔊";

  // Synchronisation de la barre télécommande smartphone (sticky mobile)
  if ($("mobileRemoteTitle")) {
    $("mobileRemoteTitle").textContent = st.channel.name;
    $("mobileRemoteVol").textContent = `${vol}%`;
    $("mobPauseBtn")?.classList.toggle("hidden", !isVod);
    if ($("mobPauseBtn")) $("mobPauseBtn").textContent = isPaused ? "▶" : "⏸";
    if ($("mobMuteBtn")) $("mobMuteBtn").textContent = vol === 0 ? "🔇" : "🔊";
    $("mobNextBtn")?.classList.toggle("hidden", !hasNext);
  }

  const logoBox = $("npLogoBox");
  if (st.channel.logo) {
    logoBox.innerHTML = `<img src="${escapeHtml(st.channel.logo)}" alt="" onerror="this.remove();" />`;
  } else {
    logoBox.textContent = getMonogram(st.channel.name);
  }

  const badge = $("npStatusBadge");
  badge.classList.toggle("paused", isPaused);
  badge.classList.toggle("audio-only", Boolean(st.audioOnly && !isPaused));
  if (isPaused) {
    badge.innerHTML = st.intermissionActive
      ? `<span class="live-dot"></span>ENTRACTE`
      : `<span class="live-dot"></span>EN PAUSE`;
  } else if (st.status === "reconnecting") {
    badge.innerHTML = `<span class="live-dot"></span>RECONNEXION (${st.retryCount}/${st.maxAutoRetries})`;
  } else if (st.status === "starting") {
    badge.innerHTML = `<span class="live-dot"></span>DÉMARRAGE…`;
  } else if (st.audioOnly) {
    badge.innerHTML = `<span class="live-dot"></span>🎧 AUDIO VOCAL`;
  } else {
    badge.innerHTML = `<span class="live-dot"></span>EN DIRECT`;
  }

  $("npQualityText").textContent = st.audioOnly
    ? `Audio seul · ${st.audioBitrate || 192} kbps`
    : `${st.quality.resolution} · ${st.quality.fps} FPS`;
  const r = st.webrtc?.rates || {};
  $("npRtcText").textContent = st.audioOnly
    ? `Opus ${r.aFps || 50} pkt/s (sans partage d'écran)`
    : `${r.vFps || st.ffmpegStats?.fps || 0} fps · ${r.vKbps || st.quality.bitrateVideo} kbps`;
  const dropsEl = $("npDropsText");
  const drops = r.vDropped ?? 0;
  dropsEl.textContent = String(drops);
  dropsEl.style.color = drops > 0 ? "#fca5a5" : "#34d399";
  $("npCodecText").textContent = st.codec || "H264";
  $("npDaveText").textContent = st.webrtc?.daveReady ? "on" : "off";
  $("npUptimeBadge").textContent = formatUptime(st.uptimeMs);

  const qKey = `${st.quality.resolution}_${st.quality.fps}`;
  if ([...$("quickQualitySelect").options].some((o) => o.value === qKey)) {
    $("quickQualitySelect").value = qKey;
  }
  $("quickCodecSelect").value = st.codec || "H264";

  // Met en évidence la tuile en cours de lecture dans la grille
  document.querySelectorAll(".media-tile").forEach((tile) => {
    const isPlayingTile =
      tile.dataset.id === String(st.channel.id) &&
      tile.dataset.type === (st.channel.type || "live");
    tile.classList.toggle("playing", isPlayingTile);
  });
}

export function renderTimerBadgeInNowPlaying() {
  const el = $("npTimerBadge");
  const st = state.automation?.sleepTimer;
  const es = state.automation?.emptyStop;
  if (st?.active) {
    if (st.mode === "end_of_vod") {
      el.textContent = "⏲️ Fin VOD";
    } else if (st.endsAt) {
      const leftMs = Math.max(0, new Date(st.endsAt).getTime() - Date.now());
      el.textContent = `⏲️ ${formatUptime(leftMs)}`;
    }
    el.classList.remove("hidden");
  } else if (es?.active && es.endsAt) {
    const leftMs = Math.max(0, new Date(es.endsAt).getTime() - Date.now());
    el.textContent = `👤 Salon vide · ${formatUptime(leftMs)}`;
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
  }
}

export function renderContinueWatching() {
  const card = $("continueWatchingCard");
  const list = $("continueWatchingList");
  const items = state.history || [];

  if (items.length === 0) {
    card.classList.add("hidden");
    return;
  }
  card.classList.remove("hidden");

  list.innerHTML = items
    .slice(0, 12)
    .map((item, idx) => {
      const hasProgress = item.isVod && item.durationSec > 0 && item.positionSec > 10;
      const pct = hasProgress ? Math.min(100, Math.round((item.positionSec / item.durationSec) * 100)) : 0;
      const subText = hasProgress
        ? `Reprendre à ${formatUptime(item.positionSec * 1000)}`
        : item.group || (item.type === "live" ? "Live TV" : "VOD");
      const logoHtml = item.logo
        ? `<img src="${escapeHtml(item.logo)}" loading="lazy" alt="" onerror="this.remove();" />`
        : escapeHtml(getMonogram(item.name));

      return `
        <div class="continue-item" data-hist-idx="${idx}">
          <button class="continue-remove" data-hist-remove="${escapeHtml(item.key)}" title="Retirer">✕</button>
          <div class="continue-top">
            <div class="continue-logo">${logoHtml}</div>
            <div class="continue-meta">
              <div class="continue-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
              <div class="continue-sub">${escapeHtml(subText)}</div>
            </div>
          </div>
          ${
            hasProgress
              ? `<div class="continue-progress-bar"><div class="continue-progress-fill" style="width:${pct}%"></div></div>`
              : ""
          }
        </div>
      `;
    })
    .join("");

  list.querySelectorAll(".continue-item").forEach((el) => {
    el.addEventListener("click", async (ev) => {
      const remBtn = ev.target.closest(".continue-remove");
      if (remBtn) {
        ev.stopPropagation();
        try {
          const data = await api(`/api/history/${encodeURIComponent(remBtn.dataset.histRemove)}`, {
            method: "DELETE",
          });
          state.history = data.history || [];
          renderContinueWatching();
        } catch (err) {
          showToast(err.message, "error");
        }
        return;
      }

      const item = items[Number(el.dataset.histIdx)];
      if (!item) return;
      if (item.type === "custom" && item.url) {
        handlePlayCustomUrl({ url: item.url, title: item.name });
      } else if (item.type === "episode" && item.url) {
        handlePlayMedia({
          type: "episode",
          episode: { id: item.id, title: item.name, group: item.group, logo: item.logo, url: item.url },
          seriesContext: item.seriesContext || null,
          name: item.name,
        });
      } else {
        handlePlayMedia({ type: item.type || "live", id: item.id, name: item.name });
      }
    });
  });
}

export function renderQueue() {
  const list = $("queueList");
  const badge = $("queueCountBadge");
  const items = state.queue || [];
  badge.textContent = String(items.length);

  if (items.length === 0) {
    list.innerHTML = `<div class="muted-text small-empty">File vide. Cliquez sur <strong>+</strong> sur une tuile ou un épisode.</div>`;
    return;
  }

  list.innerHTML = items
    .map(
      (q, i) => `
      <div class="queue-row">
        <div class="queue-row-info">
          <div class="queue-row-title" title="${escapeHtml(q.name)}">${i + 1}. ${escapeHtml(q.name)}</div>
          <div class="queue-row-sub">${escapeHtml(q.group || q.type)}</div>
        </div>
        <div class="queue-row-actions">
          <button type="button" class="tiny-icon-btn" data-q-move="${escapeHtml(q.queueId)}" data-q-delta="-1" title="Monter">↑</button>
          <button type="button" class="tiny-icon-btn" data-q-move="${escapeHtml(q.queueId)}" data-q-delta="1" title="Descendre">↓</button>
          <button type="button" class="tiny-icon-btn danger" data-q-del="${escapeHtml(q.queueId)}" title="Retirer">✕</button>
        </div>
      </div>
    `
    )
    .join("");

  list.querySelectorAll("[data-q-move]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const data = await api("/api/queue/move", {
          method: "POST",
          body: JSON.stringify({ queueId: btn.dataset.qMove, delta: Number(btn.dataset.qDelta) }),
        });
        state.queue = data.queue || [];
        renderQueue();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  list.querySelectorAll("[data-q-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const data = await api(`/api/queue/${encodeURIComponent(btn.dataset.qDel)}`, {
          method: "DELETE",
        });
        state.queue = data.queue || [];
        renderQueue();
        renderNowPlaying();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

export function renderSavedPlaylists() {
  const container = $("savedPlaylistsList");
  if (!container) return;
  const list = state.savedPlaylists || [];
  if (list.length === 0) {
    container.innerHTML = `<div class="muted-text small-empty">Aucune playlist sauvegardée (cliquez sur 💾).</div>`;
    return;
  }

  container.innerHTML = list
    .map(
      (pl) => `
      <div class="schedule-row">
        <div class="schedule-row-info">
          <div class="schedule-row-title" title="${escapeHtml(pl.name)}">🎵 ${escapeHtml(pl.name)}</div>
          <div class="schedule-row-sub">${pl.items?.length || 0} titre(s)</div>
        </div>
        <div class="queue-row-actions">
          <button type="button" class="tiny-icon-btn" data-pl-play="${escapeHtml(pl.id)}" title="Lancer">▶</button>
          <button type="button" class="tiny-icon-btn" data-pl-shuf="${escapeHtml(pl.id)}" title="Lancer en aléatoire">🔀</button>
          <button type="button" class="tiny-icon-btn danger" data-pl-del="${escapeHtml(pl.id)}" title="Supprimer">✕</button>
        </div>
      </div>
    `
    )
    .join("");

  const playPl = async (id, shuffle) => {
    const payload = { shuffle };
    if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
      payload.guildId = state.selectedVoiceTarget.guildId;
      payload.channelId = state.selectedVoiceTarget.channelId;
    }
    showToast(shuffle ? "Lancement en aléatoire…" : "Lancement de la playlist…");
    try {
      const data = await api(`/api/playlists/${encodeURIComponent(id)}/play`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.status = data.status;
      state.queue = data.queue || [];
      renderQueue();
      renderNowPlaying();
      showToast("Playlist lancée !", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  };

  container.querySelectorAll("[data-pl-play]").forEach((btn) =>
    btn.addEventListener("click", () => playPl(btn.dataset.plPlay, false))
  );
  container.querySelectorAll("[data-pl-shuf]").forEach((btn) =>
    btn.addEventListener("click", () => playPl(btn.dataset.plShuf, true))
  );
  container.querySelectorAll("[data-pl-del]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      try {
        const data = await api(`/api/playlists/${encodeURIComponent(btn.dataset.plDel)}`, {
          method: "DELETE",
        });
        state.savedPlaylists = data.playlists || [];
        renderSavedPlaylists();
        showToast("Playlist supprimée", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    })
  );
}

export function renderAutomation() {
  const auto = state.automation || {};
  const st = auto.sleepTimer || { active: false, mode: "off" };
  const es = auto.emptyStop || { active: false };
  const schedules = auto.schedules || [];

  // Sleep timer pills active state
  document.querySelectorAll("#sleepTimerPills .timer-pill").forEach((btn) => {
    const mode = btn.dataset.timerMode;
    const min = Number(btn.dataset.timerMin || 0);
    const active =
      (!st.active && mode === "off") ||
      (st.active && st.mode === "end_of_vod" && mode === "end_of_vod") ||
      (st.active && st.mode === "minutes" && mode === "minutes" && st.minutes === min);
    btn.classList.toggle("active", active);
  });

  const timerStatusEl = $("sleepTimerStatus");
  if (st.active) {
    if (st.mode === "end_of_vod") {
      timerStatusEl.textContent = "Arrêt automatique programmé à la fin du film / de l'épisode.";
    } else if (st.endsAt) {
      const leftMs = Math.max(0, new Date(st.endsAt).getTime() - Date.now());
      timerStatusEl.textContent = `Arrêt automatique dans ${formatUptime(leftMs)} (${new Date(st.endsAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })})`;
    }
    timerStatusEl.classList.remove("hidden");
  } else {
    timerStatusEl.classList.add("hidden");
  }

  const emptyEl = $("emptyStopStatus");
  if (es.active && es.endsAt) {
    const leftMs = Math.max(0, new Date(es.endsAt).getTime() - Date.now());
    emptyEl.textContent = `Salon vocal vide : arrêt auto dans ${formatUptime(leftMs)}`;
    emptyEl.classList.remove("hidden");
  } else {
    emptyEl.classList.add("hidden");
  }

  const schList = $("schedulesList");
  if (schedules.length === 0) {
    schList.innerHTML = `<div class="muted-text small-empty">Aucune diffusion programmée.</div>`;
  } else {
    schList.innerHTML = schedules
      .map(
        (s) => `
        <div class="schedule-row" style="opacity:${s.enabled ? 1 : 0.5}">
          <div class="schedule-row-info">
            <div class="schedule-row-title" title="${escapeHtml(s.channelName || s.label)}">📅 ${escapeHtml(s.channelName || s.label)}</div>
            <div class="schedule-row-sub">${escapeHtml(formatFrenchDate(s.runAtIso))}${s.repeatDaily ? " · Tous les jours" : ""}${!s.enabled ? " · Terminé" : ""}</div>
          </div>
          <button type="button" class="tiny-icon-btn danger" data-sch-del="${escapeHtml(s.id)}" title="Supprimer">✕</button>
        </div>
      `
      )
      .join("");

    schList.querySelectorAll("[data-sch-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const data = await api(`/api/schedules/${encodeURIComponent(btn.dataset.schDel)}`, {
            method: "DELETE",
          });
          if (data.automation) state.automation = data.automation;
          renderAutomation();
          showToast("Programmation supprimée", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  }

  renderTimerBadgeInNowPlaying();
}

export function renderVoicePanel() {
  const { ownerVoice, channels } = state.voice;
  const myVoiceCard = $("myVoiceCard");
  const select = $("voiceChannelSelect");

  $("myVoiceSub").textContent = ownerVoice
    ? `${ownerVoice.guildName} · ${ownerVoice.channelName}`
    : "Rejoins un salon vocal sur Discord";

  myVoiceCard.classList.toggle("selected", state.selectedVoiceMode === "owner");

  // Reconstruit le dropdown des salons groupés par serveur
  const currentVal =
    state.selectedVoiceMode === "custom" && state.selectedVoiceTarget
      ? `${state.selectedVoiceTarget.guildId}:${state.selectedVoiceTarget.channelId}`
      : "";

  const grouped = new Map();
  for (const ch of channels || []) {
    if (!grouped.has(ch.guildName)) grouped.set(ch.guildName, []);
    grouped.get(ch.guildName).push(ch);
  }

  let html = `<option value="">Choisir un autre salon…</option>`;
  for (const [guildName, list] of grouped.entries()) {
    html += `<optgroup label="${escapeHtml(guildName)}">`;
    for (const ch of list) {
      const val = `${ch.guildId}:${ch.channelId}`;
      const selected = val === currentVal ? "selected" : "";
      const members = ch.memberCount > 0 ? ` (${ch.memberCount})` : "";
      html += `<option value="${escapeHtml(val)}" ${selected}>🔊 ${escapeHtml(ch.channelName)}${members}</option>`;
    }
    html += `</optgroup>`;
  }
  select.innerHTML = html;
}

export function renderSubscription() {
  const sub = state.subscription;
  if (!sub) return;
  $("subServer").textContent = sub.server || "—";
  $("subUser").textContent = sub.username || "—";
  $("subStatus").textContent = sub.status || "—";
  $("subExp").textContent = formatFrenchDate(sub.expDate);
  $("subConns").textContent =
    sub.maxConnections != null
      ? `${sub.activeConnections ?? 0} / ${sub.maxConnections}`
      : "—";
  $("subFormat").textContent = sub.format || "—";
  $("subCheckedAt").textContent = sub.checkedAt
    ? `Vérifié ${formatRelativeTime(sub.checkedAt)}`
    : "";
}

export function renderCatalogCounts() {
  $("countLive").textContent = formatNumber(state.counts.live);
  $("countVod").textContent = state.counts.vod > 0 ? formatNumber(state.counts.vod) : "VOD";
  $("countSeries").textContent = state.counts.series > 0 ? formatNumber(state.counts.series) : "TV";
}

export function renderCategoriesSelect() {
  const select = $("catalogCategory");
  const cur = state.catalog.category;
  let html = `<option value="">Toutes les catégories (${state.catalog.categories.length})</option>`;
  for (const cat of state.catalog.categories) {
    const sel = cat.name === cur ? "selected" : "";
    html += `<option value="${escapeHtml(cat.name)}" ${sel}>${escapeHtml(cat.name)} (${cat.count})</option>`;
  }
  select.innerHTML = html;
}

export function renderAccessList() {
  const container = $("accessList");
  const owner = state.bot?.owner;
  let html = "";

  if (owner) {
    html += `
      <div class="access-item">
        <div class="access-item-left">
          <div class="access-item-top">
            <strong>${escapeHtml(owner.displayName)}</strong>
            <span class="role-badge owner">Propriétaire</span>
          </div>
          <span class="muted-text mono">${escapeHtml(owner.id)}</span>
        </div>
        <button class="btn btn-secondary btn-sm" data-copy-id="${escapeHtml(owner.id)}">Copier</button>
      </div>
    `;
  }

  for (const user of state.accessList) {
    html += `
      <div class="access-item">
        <div class="access-item-left">
          <div class="access-item-top">
            <strong>${escapeHtml(user.label)}</strong>
            <span class="role-badge ${user.role === "admin" ? "admin" : "user"}">${
              user.role === "admin" ? "Admin" : "Utilisateur"
            }</span>
          </div>
          <span class="muted-text mono">${escapeHtml(user.id)}</span>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-secondary btn-sm" data-copy-id="${escapeHtml(user.id)}">Copier</button>
          <button class="btn btn-danger-soft btn-sm" data-remove-id="${escapeHtml(user.id)}">Retirer</button>
        </div>
      </div>
    `;
  }

  container.innerHTML = html;
  $("accessQuota").textContent = `${state.accessList.length} accès directs sur 100 maximum`;

  container.querySelectorAll("[data-copy-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigator.clipboard?.writeText(btn.dataset.copyId);
      showToast("ID Discord copié", "success");
    });
  });

  container.querySelectorAll("[data-remove-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api(`/api/access/${encodeURIComponent(btn.dataset.removeId)}`, {
          method: "DELETE",
        });
        state.accessList = res.accessList;
        renderAccessList();
        showToast("Accès retiré", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

export function renderMusicAudioModeButton() {
  const isAudioOnly = state.settings?.musicAudioOnly !== false;
  const btn = $("musicAudioOnlyQuickBtn");
  const label = $("musicAudioOnlyQuickLabel");
  if (!btn || !label) return;
  btn.classList.toggle("active", isAudioOnly);
  label.textContent = isAudioOnly
    ? "🎧 Mode : Audio vocal seul (sans stream)"
    : "📺 Mode : Écran TV + Paroles";
}

export function renderSettingsForm() {
  const s = state.settings;
  if (!s) return;
  $("setBotName").value = s.botName || "";
  $("setPrefix").value = s.prefix || "!";
  $("setResolution").value = s.resolution || "1080p";
  $("setFps").value = String(s.fps || 30);
  $("setCodec").value = s.videoCodec || "H264";
  $("setEncoder").value = s.videoEncoder || "software";
  $("setPreset").value = s.x264Preset || "superfast";
  $("setBitrateVideo").value = s.bitrateVideo || 4500;
  $("setAudioBitrate").value = s.audioBitrate || 192;
  $("setViewerBufferMs").value = s.viewerBufferMs ?? 150;
  $("setVodAudioLang").value = s.vodAudioLang || "fr";
  $("setVodSubLang").value = s.vodSubtitleLang || "off";
  $("setStreamPreview").checked = Boolean(s.streamPreview);
  $("setStopLeavesVoice").checked = Boolean(s.stopLeavesVoice);
  $("setAutoStopEmptyMinutes").value = String(s.autoStopEmptyMinutes ?? 0);
  $("setAutoSportFps").checked = Boolean(s.autoSportFps);
  $("setAutoGamingFps").checked = s.autoGamingFps !== false;
  $("setWatchPartyEnabled").checked = Boolean(s.watchPartyEnabled);
  $("setAutoNextEpisode").checked = s.autoNextEpisode !== false;
  $("setAutoNextYoutube").checked = s.autoNextYoutube !== false;
  $("setAutoMusicRadio").checked = s.autoMusicRadio !== false;
  $("setMusicLyrics").checked = s.musicLyrics !== false;
  $("setMusicAudioOnly").checked = s.musicAudioOnly !== false;
  $("setPauseIntermission").checked = s.pauseIntermissionScreen !== false;
  $("setAutoFreezeFallback").checked = s.autoFreezeFallback !== false;
  $("setUiTheme").value = s.uiTheme || "default";
  $("setDiscordPresence").checked = s.discordPresence !== false;
  renderMusicAudioModeButton();

  // Logo Mask
  const lm = s.logoMask || {};
  $("setLogoMaskEnabled").checked = Boolean(lm.enabled);
  $("setLogoMaskText").value = lm.text || "";
  $("setLogoMaskBoxColor").value = lm.boxColor || "#000000";
  $("setLogoMaskTextColor").value = lm.textColor || "#ffffff";
  $("setLogoMaskWidth").value = lm.widthPct ?? 16;
  $("setLogoMaskHeight").value = lm.heightPct ?? 9;
  const activeZones = new Set(Array.isArray(lm.zones) ? lm.zones : ["top-right"]);
  document.querySelectorAll("#logoZonesPicker .zone-pill").forEach((btn) => {
    btn.classList.toggle("active", activeZones.has(btn.dataset.zone));
  });

  // Screen Text
  const st = s.screenText || {};
  $("setScreenTextEnabled").checked = Boolean(st.enabled);
  $("setScreenTextValue").value = st.text || "";
  $("screenTextLen").textContent = String((st.text || "").length);
  $("setScreenTextPos").value = st.position || "bottom";
  $("setScreenTextSize").value = st.sizePct ?? 3.5;
  $("setScreenTextColor").value = st.textColor || "#ffffff";
  $("setScreenTextBg").value = st.bgColor || "#000000";
  $("setScreenTextScroll").checked = Boolean(st.scrolling);
}

export function renderEvents() {
  const container = $("eventsList");
  if (!state.events.length) {
    container.innerHTML = `<div class="muted-text">Aucun événement récent.</div>`;
    return;
  }

  container.innerHTML = state.events
    .map(
      (evt) => `
      <div class="event-row">
        <div>
          <div class="event-title">${escapeHtml(evt.title)}</div>
          ${evt.details ? `<div class="event-details">${escapeHtml(evt.details)}</div>` : ""}
        </div>
        <div class="event-meta">
          <span class="source-pill ${evt.source === "discord" ? "discord" : ""}">${
            evt.source === "discord" ? "Discord" : "Panel"
          }</span>
          <span class="muted-text">${escapeHtml(formatRelativeTime(evt.timestamp))}</span>
        </div>
      </div>
    `
    )
    .join("");
}

export function appendLogEntry(entry) {
  const term = $("logsTerminal");
  const div = document.createElement("div");
  div.className = `log-line ${entry.level || "info"}`;
  div.textContent = entry.line;
  term.appendChild(div);

  while (term.children.length > 400) {
    term.removeChild(term.firstChild);
  }

  if ($("followLogsToggle").checked) {
    term.scrollTop = term.scrollHeight;
  }
}

export function renderAllLogs() {
  const term = $("logsTerminal");
  term.innerHTML = "";
  for (const entry of state.logs) {
    appendLogEntry(entry);
  }
}

export function renderMediaAccountBadges() {
  const a = state.mediaAccounts || {};
  const twPill = $("twitchAccountPill");
  if (twPill) {
    twPill.textContent = a.twitchLinked ? "Compte lié" : "Pubs possibles";
    twPill.style.color = a.twitchLinked ? "#6ee7b7" : "";
  }
  const ytPill = $("youtubeAccountPill");
  if (ytPill) {
    ytPill.textContent = a.youtubeLinked ? "Compte lié" : "Sans compte";
    ytPill.style.color = a.youtubeLinked ? "#6ee7b7" : "";
  }
  if ($("accTwitchStatus")) $("accTwitchStatus").textContent = a.twitchLinked ? "· Lié ✅" : "· Non lié";
  if ($("accYoutubeStatus")) $("accYoutubeStatus").textContent = a.youtubeLinked ? "· Lié ✅" : "· Non lié";
  if ($("accDeezerStatus")) $("accDeezerStatus").textContent = a.deezerLinked ? "· Lié ✅" : "· Non lié";
  if ($("accDebridStatus")) {
    $("accDebridStatus").textContent = a.debridLinked ? `· ${a.debridProvider.toUpperCase()} lié ✅` : "· Non lié";
  }
  if ($("setDebridProvider") && a.debridProvider !== undefined) {
    $("setDebridProvider").value = a.debridProvider || "";
  }
  const dbPill = $("debridAccountPill");
  if (dbPill) {
    dbPill.textContent = a.debridLinked ? `${a.debridProvider.toUpperCase()} connecté` : "Non configuré";
    dbPill.style.color = a.debridLinked ? "#6ee7b7" : "";
  }
}

export async function handlePlayMedia({ type, id, episode, seriesContext = null, name }) {
  const payload = { type, id, episode, seriesContext };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }

  showToast(`Lancement de ${name || "la chaîne"}…`);
  try {
    const data = await api("/api/play", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.status = data.status;
    renderNowPlaying();
    showToast(`Lecture active : ${name}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function handlePlayCustomUrl({ url, title }) {
  const payload = { url, title };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }
  showToast(`Analyse et lancement de ${title || "l'URL"}…`);
  try {
    const data = await api("/api/play-url", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.status = data.status;
    renderNowPlaying();
    showToast(`Diffusion lancée : ${data.status?.channel?.name || title || "URL"}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function handleEnqueue(item) {
  try {
    const data = await api("/api/queue/add", {
      method: "POST",
      body: JSON.stringify(item),
    });
    state.queue = data.queue || [];
    renderQueue();
    renderNowPlaying();
    showToast(`Ajouté à la file (#${state.queue.length}) : ${item.name}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

/* Hubs médias : Twitch, YouTube, Musique, Radios, ARTE, Animes, Kick, Clips, Debrid & Vidéothèque locale */
import {
  state,
  $,
  escapeHtml,
  formatNumber,
  getMonogram,
  showToast,
  api,
} from "./core.js?v=20261124b";
import {
  renderNowPlaying,
  renderQueue,
  handlePlayMedia,
  handleEnqueue,
} from "./playbackRender.js?v=20261124b";
import {
  handleToggleFavorite,
  openSeriesModal,
  openMediaDetailsModal,
} from "./iptvCatalog.js?v=20261124b";

export async function handlePlayPlatformMedia({ platform, target = "", track = null, station = null, meta = {}, label = "" }) {
  const payload = { platform, target, track, station, meta };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }
  showToast(`Résolution et lancement de ${label || target || "la source"}…`);
  try {
    const data = await api("/api/media/play", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.status = data.status;
    renderNowPlaying();
    showToast(`Lecture active : ${data.status?.channel?.name || label}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function handleToggleMediaFavorite(platform, item, btnEl) {
  try {
    const data = await api("/api/media/favorites/toggle", {
      method: "POST",
      body: JSON.stringify({ platform, item }),
    });
    state.mediaFavorites[platform] = data.list || [];
    if (btnEl) btnEl.classList.toggle("active", data.favorited);
    showToast(data.favorited ? "Ajouté aux favoris" : "Retiré des favoris", "success");
    if (platform === "twitch" && state.twitch.view === "favorites") loadTwitchFeed();
    if (platform === "youtube" && state.youtube.view === "favorites") loadYouTubeFeed();
    if (platform === "kick" && state.kick.view === "favorites") loadKickFeed();
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function loadTwitchFeed() {
  const grid = $("twitchGrid");
  const label = $("twitchSectionLabel");
  grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Chargement Twitch…</div>`;

  try {
    const params = new URLSearchParams({
      q: state.twitch.q,
      category: state.twitch.category || "",
      view: state.twitch.view,
    });
    const data = await api(`/api/media/twitch?${params.toString()}`);
    state.twitch.loaded = true;
    const channels = data.channels || [];
    const favIds = new Set((state.mediaFavorites.twitch || []).map((f) => String(f.id)));

    if (state.twitch.view === "favorites") label.textContent = "CHAÎNES TWITCH FAVORITES";
    else if (state.twitch.view === "history") label.textContent = "HISTORIQUE TWITCH";
    else if (state.twitch.view === "following") label.textContent = "CHAÎNES SUIVIES EN LIVE";
    else if (state.twitch.q) label.textContent = `CHAÎNES (${channels.length})`;
    else if (state.twitch.category) label.textContent = `${state.twitch.category.toUpperCase()} · EN DIRECT`;
    else label.textContent = "LIVES LES PLUS REGARDÉS";

    if (channels.length === 0) {
      grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">${
        state.twitch.view === "following"
          ? "Aucune chaîne suivie en live (vérifie que ton jeton Twitch est lié dans Paramètres)."
          : state.twitch.view === "favorites"
            ? "Aucune chaîne Twitch en favori."
            : state.twitch.view === "history"
              ? "Aucun live Twitch regardé pour l'instant."
              : "Aucune chaîne trouvée."
      }</div>`;
      return;
    }

    grid.innerHTML = channels
      .map((ch, idx) => {
        const isFav = favIds.has(String(ch.id));
        const badge = ch.isLive
          ? `<span class="rich-thumb-badge live"><span class="live-dot" style="background:#fff"></span>${escapeHtml(ch.viewersText || "LIVE")}</span>`
          : `<span class="rich-thumb-badge offline">Hors ligne</span>`;
        const thumb = ch.thumbnail
          ? `<img src="${escapeHtml(ch.thumbnail)}" loading="lazy" alt="" />`
          : `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--text-muted);font-weight:700">${escapeHtml(getMonogram(ch.name))}</div>`;
        const avatar = ch.avatar
          ? `<img class="rich-avatar" src="${escapeHtml(ch.avatar)}" loading="lazy" alt="" />`
          : `<div class="rich-avatar" style="display:grid;place-items:center;font-size:11px;font-weight:700">${escapeHtml(getMonogram(ch.name))}</div>`;

        return `
          <div class="rich-card" data-tw-idx="${idx}">
            <div class="rich-thumb">
              ${thumb}
              <button class="tile-queue-btn" data-tw-q="${idx}" title="Ajouter à la file">+</button>
              <button class="tile-fav-btn${isFav ? " active" : ""}" data-tw-fav="${idx}" title="Favori">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
              </button>
              ${badge}
            </div>
            <div class="rich-card-body">
              ${avatar}
              <div class="rich-meta">
                <div class="rich-title" title="${escapeHtml(ch.title || ch.name)}">${escapeHtml(ch.name)}</div>
                <div class="rich-sub" title="${escapeHtml(ch.title)}">${escapeHtml(ch.game ? `${ch.game} · ${ch.title}` : ch.title)}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".rich-card").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const idx = Number(card.dataset.twIdx);
        const ch = channels[idx];
        if (!ch) return;
        const favBtn = ev.target.closest("[data-tw-fav]");
        if (favBtn) {
          ev.stopPropagation();
          handleToggleMediaFavorite("twitch", ch, favBtn);
          return;
        }
        const qBtn = ev.target.closest("[data-tw-q]");
        if (qBtn) {
          ev.stopPropagation();
          handleEnqueue({
            type: "twitch",
            id: ch.login || ch.id,
            name: `Twitch · ${ch.name}`,
            group: ch.game || "Twitch",
            logo: ch.thumbnail || ch.avatar || "",
            url: ch.url,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "twitch",
          target: ch.url || ch.login || ch.id,
          meta: ch,
          label: ch.name,
        });
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur Twitch : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadYouTubeFeed() {
  const area = $("youtubeResultsArea");
  area.innerHTML = `<div class="catalog-placeholder">${
    state.youtube.q ? "Recherche YouTube…" : "Chargement des recommandations YouTube…"
  }</div>`;

  try {
    const params = new URLSearchParams({ q: state.youtube.q, view: state.youtube.view });
    const data = await api(`/api/media/youtube?${params.toString()}`);
    state.youtube.loaded = true;
    const channels = data.channels || [];
    const videos = data.videos || [];
    const favIds = new Set((state.mediaFavorites.youtube || []).map((f) => String(f.id)));

    if (channels.length === 0 && videos.length === 0) {
      area.innerHTML = `<div class="catalog-placeholder">${
        state.youtube.view === "favorites"
          ? "Aucune chaîne YouTube en favori."
          : state.youtube.view === "history"
            ? "Aucune vidéo YouTube regardée pour l'instant."
            : !state.youtube.q
              ? "Cherche une vidéo, une playlist (<code>youtube.com/playlist?list=…</code>) ou une chaîne. Après ta 1ʳᵉ vidéo ou ton 1ᵉʳ favori, tes recommandations apparaîtront ici !"
              : "Aucun résultat YouTube trouvé."
      }</div>`;
      return;
    }

    let html = "";
    if (data.playlistTitle && videos.length > 0) {
      html += `
        <div class="card-title-row mb-10">
          <div>
            <strong>📑 ${escapeHtml(data.playlistTitle)}</strong>
            <span class="muted-text"> · ${videos.length} vidéos</span>
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" id="ytPlaylistPlayAllBtn" class="btn btn-primary btn-xs">▶ Tout lire</button>
            <button type="button" id="ytPlaylistQueueAllBtn" class="btn btn-secondary btn-xs">+ Tout mettre en file</button>
          </div>
        </div>
      `;
    }
    if (channels.length > 0) {
      html += `<div class="media-section-label">CHAÎNES</div><div class="yt-channels-grid">`;
      html += channels
        .map((c, idx) => {
          const isFav = favIds.has(String(c.id));
          return `
            <div class="yt-channel-card" data-ytch-idx="${idx}">
              <div class="yt-channel-left">
                ${c.avatar ? `<img class="rich-avatar" src="${escapeHtml(c.avatar)}" loading="lazy" alt="" />` : `<div class="rich-avatar"></div>`}
                <div class="rich-meta">
                  <div class="rich-title">${escapeHtml(c.name)}</div>
                  <div class="rich-sub">${escapeHtml([c.handle, c.subscribers].filter(Boolean).join(" · "))}</div>
                </div>
              </div>
              <button type="button" class="btn btn-secondary btn-xs${isFav ? " active" : ""}" data-ytch-fav="${idx}">${isFav ? "★" : "☆"}</button>
            </div>
          `;
        })
        .join("");
      html += `</div>`;
    }

    if (videos.length > 0) {
      const clearHistBtn =
        state.youtube.view === "history"
          ? `<button type="button" id="clearYtHistBtn" class="btn btn-secondary btn-xs" style="margin-left:8px">Effacer l'historique</button>`
          : "";
      const secTitle =
        state.youtube.view === "history"
          ? "HISTORIQUE YOUTUBE"
          : data.playlistTitle
            ? "VIDÉOS DE LA PLAYLIST"
            : data.isRecommendation
              ? "RECOMMANDÉ POUR TOI"
              : "VIDÉOS";
      html += `<div class="media-section-label" style="display:flex;align-items:center;justify-content:space-between"><span>${secTitle}</span>${clearHistBtn}</div><div class="media-rich-grid">`;
      html += videos
        .map(
          (v, idx) => `
          <div class="rich-card" data-ytv-idx="${idx}">
            <div class="rich-thumb">
              <img src="${escapeHtml(v.thumbnail)}" loading="lazy" alt="" />
              <button class="tile-queue-btn" data-ytv-q="${idx}" title="Ajouter à la file">+</button>
              ${
                v.durationText
                  ? `<span class="rich-thumb-badge${v.isLive ? " live" : ""}">${escapeHtml(v.durationText)}</span>`
                  : ""
              }
            </div>
            <div class="rich-card-body">
              <div class="rich-meta">
                <div class="rich-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</div>
                <div class="rich-sub">${escapeHtml([v.channelName, v.viewsText].filter(Boolean).join(" · "))}</div>
              </div>
            </div>
          </div>
        `
        )
        .join("");
      html += `</div>`;
    }

    area.innerHTML = html;

    area.querySelector("#clearYtHistBtn")?.addEventListener("click", async () => {
      await api("/api/media/history/clear", { method: "POST", body: JSON.stringify({ platform: "youtube" }) });
      loadYouTubeFeed();
    });

    area.querySelector("#ytPlaylistPlayAllBtn")?.addEventListener("click", async () => {
      if (!videos.length) return;
      await handlePlayPlatformMedia({
        platform: "youtube",
        target: videos[0].url || videos[0].id,
        meta: videos[0],
        label: videos[0].title,
      });
      for (const v of videos.slice(1, 50)) {
        await api("/api/queue/add", {
          method: "POST",
          body: JSON.stringify({
            type: "youtube",
            id: v.id,
            name: v.title,
            group: `YouTube · ${v.channelName || "Playlist"}`,
            logo: v.thumbnail || "",
            url: v.url,
          }),
        }).catch(() => {});
      }
      showToast(`Playlist YouTube lancée (+ ${Math.min(videos.length - 1, 49)} en file) !`, "success");
    });

    area.querySelector("#ytPlaylistQueueAllBtn")?.addEventListener("click", async () => {
      for (const v of videos.slice(0, 50)) {
        await api("/api/queue/add", {
          method: "POST",
          body: JSON.stringify({
            type: "youtube",
            id: v.id,
            name: v.title,
            group: `YouTube · ${v.channelName || "Playlist"}`,
            logo: v.thumbnail || "",
            url: v.url,
          }),
        }).catch(() => {});
      }
      showToast(`${Math.min(videos.length, 50)} vidéos YouTube ajoutées à la file !`, "success");
    });

    area.querySelectorAll(".yt-channel-card").forEach((el) => {
      el.addEventListener("click", (ev) => {
        const idx = Number(el.dataset.ytchIdx);
        const ch = channels[idx];
        const favBtn = ev.target.closest("[data-ytch-fav]");
        if (favBtn) {
          ev.stopPropagation();
          handleToggleMediaFavorite("youtube", ch, favBtn);
          return;
        }
        $("youtubeSearchInput").value = ch.name;
        state.youtube.view = "browse";
        state.youtube.q = ch.name;
        $("youtubeFavBtn").classList.remove("active");
        loadYouTubeFeed();
      });
    });

    area.querySelectorAll("[data-ytv-idx]").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const idx = Number(card.dataset.ytvIdx);
        const v = videos[idx];
        if (!v) return;
        const qBtn = ev.target.closest("[data-ytv-q]");
        if (qBtn) {
          ev.stopPropagation();
          handleEnqueue({
            type: "youtube",
            id: v.id,
            name: v.title,
            group: `YouTube · ${v.channelName || "Vidéo"}`,
            logo: v.thumbnail || "",
            url: v.url,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "youtube",
          target: v.url || v.id,
          meta: v,
          label: v.title,
        });
      });
    });
  } catch (err) {
    area.innerHTML = `<div class="catalog-placeholder">Erreur YouTube : ${escapeHtml(err.message)}</div>`;
  }
}

export async function openMusicCollectionModal(kind, id, titleFallback = "Collection") {
  $("musicCollectionModal").classList.remove("hidden");
  $("musicColTitle").textContent = titleFallback;
  $("musicColSub").textContent = "Chargement des titres…";
  $("musicColTracksList").innerHTML = `<div class="muted-text">Chargement…</div>`;
  state.music.modalTracks = [];

  try {
    const data = await api(
      `/api/media/music/collection?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`
    );
    $("musicColTitle").textContent = data.title || titleFallback;
    $("musicColSub").textContent = data.subtitle || `${(data.tracks || []).length} titres`;
    state.music.modalTracks = data.tracks || [];
    renderMusicModalTracks();
  } catch (err) {
    $("musicColSub").textContent = `Erreur : ${err.message}`;
  }
}

export function renderMusicModalTracks() {
  const tracks = state.music.modalTracks || [];
  const list = $("musicColTracksList");
  if (!tracks.length) {
    list.innerHTML = `<div class="muted-text">Aucun titre trouvé.</div>`;
    return;
  }
  list.innerHTML = tracks
    .map(
      (t, idx) => `
      <div class="track-row" data-mcol-idx="${idx}">
        <div class="track-cover">
          ${t.cover ? `<img src="${escapeHtml(t.cover)}" loading="lazy" alt="" />` : "♪"}
        </div>
        <div class="track-info">
          <div class="track-title-line">
            <span class="track-title-text">${escapeHtml(t.title)}</span>
            ${t.explicit ? `<span class="explicit-badge">E</span>` : ""}
          </div>
          <div class="track-sub">${escapeHtml([t.artist, t.album].filter(Boolean).join(" · "))}</div>
        </div>
        <div class="track-right">
          <span class="muted-text mono">${escapeHtml(t.durationText || "")}</span>
          <button type="button" class="btn btn-secondary btn-xs" data-mcol-q="${idx}">+ File</button>
        </div>
      </div>
    `
    )
    .join("");

  list.querySelectorAll(".track-row").forEach((row) => {
    row.addEventListener("click", (ev) => {
      const idx = Number(row.dataset.mcolIdx);
      const t = tracks[idx];
      if (!t) return;
      const qBtn = ev.target.closest("[data-mcol-q]");
      if (qBtn) {
        ev.stopPropagation();
        handleEnqueue({
          type: "music",
          id: t.id,
          name: `${t.artist} — ${t.title}`,
          group: (t.provider || "music").toUpperCase(),
          logo: t.cover || "",
          track: t,
        });
        return;
      }
      $("musicCollectionModal").classList.add("hidden");
      handlePlayPlatformMedia({
        platform: "music",
        track: t,
        label: `${t.artist} — ${t.title}`,
      });
    });
  });
}

export async function loadMusicFeed() {
  const area = $("musicResultsArea");
  area.innerHTML = `<div class="catalog-placeholder">Chargement de la musique…</div>`;

  try {
    const params = new URLSearchParams({
      provider: state.music.provider,
      q: state.music.q,
      view: state.music.view,
    });
    const data = await api(`/api/media/music?${params.toString()}`);
    state.music.loaded = true;

    if (data.notice && !(data.tracks || []).length) {
      area.innerHTML = `<div class="catalog-placeholder">${escapeHtml(data.notice)}</div>`;
      return;
    }

    const tracks = data.tracks || [];
    const albums = data.albums || [];
    const playlists = data.playlists || [];

    if (!tracks.length && !albums.length && !playlists.length) {
      area.innerHTML = `<div class="catalog-placeholder">${
        state.music.view === "history"
          ? "Aucun titre écouté pour l'instant."
          : "Aucun résultat musical trouvé."
      }</div>`;
      return;
    }

    let html = "";

    // Si une playlist/album Spotify complète a été collée
    if (data.collectionTitle && tracks.length > 1) {
      html += `
        <div class="card-title-row mb-10">
          <div>
            <strong>${escapeHtml(data.collectionTitle)}</strong>
            <span class="muted-text"> · ${tracks.length} titres</span>
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" id="spotifyPlayAllBtn" class="btn btn-primary btn-xs">▶ Tout lire</button>
            <button type="button" id="spotifyQueueAllBtn" class="btn btn-secondary btn-xs">+ Tout mettre en file</button>
          </div>
        </div>
      `;
    }

    if (tracks.length > 0) {
      const clearBtn =
        state.music.view === "history"
          ? `<button type="button" id="clearMusicHistBtn" class="btn btn-secondary btn-xs">Effacer l'historique</button>`
          : "";
      const sectionTitle =
        state.music.view === "history"
          ? "HISTORIQUE MUSIQUE"
          : state.music.q
            ? `TITRES (${tracks.length})`
            : state.music.provider === "deezer"
              ? "TITRES DU MOMENT"
              : "MIX DE TITRES";

      html += `<div class="media-section-label" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px"><span>${sectionTitle}</span>${clearBtn}</div>`;
      html += `<div class="music-tracks-list">`;
      html += tracks
        .map(
          (t, idx) => `
          <div class="track-row" data-m-idx="${idx}">
            <div class="track-cover">
              ${t.cover ? `<img src="${escapeHtml(t.cover)}" loading="lazy" alt="" />` : "♪"}
            </div>
            <div class="track-info">
              <div class="track-title-line">
                <span class="track-title-text">${escapeHtml(t.title)}</span>
                ${t.explicit ? `<span class="explicit-badge">E</span>` : ""}
              </div>
              <div class="track-sub">${escapeHtml([t.artist, t.album].filter(Boolean).join(" · "))}</div>
            </div>
            <div class="track-right">
              <span class="muted-text mono">${escapeHtml(t.durationText || "")}</span>
              <button type="button" class="btn btn-secondary btn-xs" data-m-q="${idx}" title="Ajouter à la file">+ File</button>
            </div>
          </div>
        `
        )
        .join("");
      html += `</div>`;
    }

    if (playlists.length > 0) {
      html += `<div class="media-section-label" style="margin-top:16px;margin-bottom:8px">PLAYLISTS POPULAIRES</div><div class="music-square-grid">`;
      html += playlists
        .slice(0, 8)
        .map(
          (p, idx) => `
          <div class="music-square-card" data-mpl-idx="${idx}">
            <div class="music-square-cover">${p.cover ? `<img src="${escapeHtml(p.cover)}" loading="lazy" alt="" />` : ""}</div>
            <div class="music-square-title" title="${escapeHtml(p.title)}">${escapeHtml(p.title)}</div>
            <div class="music-square-sub">${escapeHtml(p.subtitle || "")}</div>
          </div>
        `
        )
        .join("");
      html += `</div>`;
    }

    if (albums.length > 0) {
      html += `<div class="media-section-label" style="margin-top:16px;margin-bottom:8px">ALBUMS</div><div class="music-square-grid">`;
      html += albums
        .slice(0, 8)
        .map(
          (a, idx) => `
          <div class="music-square-card" data-mal-idx="${idx}">
            <div class="music-square-cover">${a.cover ? `<img src="${escapeHtml(a.cover)}" loading="lazy" alt="" />` : ""}</div>
            <div class="music-square-title" title="${escapeHtml(a.title)}">${escapeHtml(a.title)}</div>
            <div class="music-square-sub">${escapeHtml(a.subtitle || "")}</div>
          </div>
        `
        )
        .join("");
      html += `</div>`;
    }

    area.innerHTML = html;

    area.querySelector("#clearMusicHistBtn")?.addEventListener("click", async () => {
      await api("/api/media/history/clear", { method: "POST", body: JSON.stringify({ platform: "music" }) });
      loadMusicFeed();
    });

    area.querySelector("#spotifyPlayAllBtn")?.addEventListener("click", async () => {
      await handlePlayPlatformMedia({ platform: "music", track: tracks[0], label: `${tracks[0].artist} — ${tracks[0].title}` });
      for (const t of tracks.slice(1, 50)) {
        await api("/api/queue/add", {
          method: "POST",
          body: JSON.stringify({ type: "music", id: t.id, name: `${t.artist} — ${t.title}`, group: "SPOTIFY", logo: t.cover || "", track: t }),
        }).catch(() => {});
      }
    });

    area.querySelector("#spotifyQueueAllBtn")?.addEventListener("click", async () => {
      for (const t of tracks.slice(0, 50)) {
        await api("/api/queue/add", {
          method: "POST",
          body: JSON.stringify({ type: "music", id: t.id, name: `${t.artist} — ${t.title}`, group: "SPOTIFY", logo: t.cover || "", track: t }),
        }).catch(() => {});
      }
      showToast(`${Math.min(tracks.length, 50)} titres Spotify ajoutés à la file !`, "success");
    });

    area.querySelectorAll("[data-m-idx]").forEach((row) => {
      row.addEventListener("click", (ev) => {
        const idx = Number(row.dataset.mIdx);
        const t = tracks[idx];
        if (!t) return;
        const qBtn = ev.target.closest("[data-m-q]");
        if (qBtn) {
          ev.stopPropagation();
          handleEnqueue({
            type: "music",
            id: t.id,
            name: `${t.artist} — ${t.title}`,
            group: (t.provider || state.music.provider).toUpperCase(),
            logo: t.cover || "",
            track: t,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "music",
          track: t,
          label: `${t.artist} — ${t.title}`,
        });
      });
    });

    area.querySelectorAll("[data-mpl-idx]").forEach((card) => {
      card.addEventListener("click", () => {
        const p = playlists[Number(card.dataset.mplIdx)];
        if (p) openMusicCollectionModal("playlist", p.id, p.title);
      });
    });

    area.querySelectorAll("[data-mal-idx]").forEach((card) => {
      card.addEventListener("click", () => {
        const a = albums[Number(card.dataset.malIdx)];
        if (a) openMusicCollectionModal("album", a.id, a.title);
      });
    });
  } catch (err) {
    area.innerHTML = `<div class="catalog-placeholder">Erreur Musique : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadRadioFeed() {
  const grid = $("radioGrid");
  grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Chargement des radios…</div>`;
  try {
    const params = new URLSearchParams({
      q: state.radio.q || "",
      category: state.radio.category || "",
    });
    const data = await api(`/api/media/radios?${params.toString()}`);
    state.radio.loaded = true;
    const stations = data.stations || [];
    if (!stations.length) {
      grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Aucune radio trouvée pour « ${escapeHtml(state.radio.q)} ».</div>`;
      return;
    }

    grid.innerHTML = stations
      .map(
        (st, idx) => `
        <div class="radio-card" data-radio-idx="${idx}">
          <div class="radio-card-icon">
            ${
              st.favicon
                ? `<img src="${escapeHtml(st.favicon)}" loading="lazy" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='inline'" /><span style="display:none">📻</span>`
                : `<span>📻</span>`
            }
          </div>
          <div class="radio-card-meta">
            <div class="radio-card-name" title="${escapeHtml(st.name)}">${escapeHtml(st.name)}</div>
            <div class="radio-card-tags">${escapeHtml([st.tags, st.bitrate ? `${st.bitrate}k` : ""].filter(Boolean).join(" · "))}</div>
          </div>
          <button type="button" class="btn btn-secondary btn-xs" data-radio-q="${idx}" title="Ajouter à la file">+</button>
        </div>
      `
      )
      .join("");

    grid.querySelectorAll(".radio-card").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const st = stations[Number(card.dataset.radioIdx)];
        if (!st) return;
        if (ev.target.closest("[data-radio-q]")) {
          ev.stopPropagation();
          handleEnqueue({
            type: "radio",
            id: st.id,
            name: st.name,
            group: "RADIO FM",
            logo: st.favicon || "",
            url: st.url,
            station: st,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "radio",
          station: st,
          label: st.name,
        });
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur Radios : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadArteFeed() {
  const grid = $("arteGrid");
  grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Chargement d'ARTE.tv…</div>`;
  try {
    const params = new URLSearchParams({
      q: state.arte.q || "",
      category: state.arte.category || "home",
    });
    const data = await api(`/api/media/arte?${params.toString()}`);
    state.arte.loaded = true;
    const videos = data.videos || [];
    if (!videos.length) {
      grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Aucun programme ARTE.tv trouvé.</div>`;
      return;
    }

    grid.innerHTML = videos
      .map(
        (v, idx) => `
        <div class="rich-card" data-arte-idx="${idx}">
          <div class="rich-thumb">
            ${v.thumbnail ? `<img src="${escapeHtml(v.thumbnail)}" loading="lazy" alt="" />` : `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--text-muted)">ARTE</div>`}
            <button class="tile-queue-btn" data-arte-q="${idx}" title="Ajouter à la file">+</button>
            ${v.durationText ? `<span class="rich-thumb-badge">${escapeHtml(v.durationText)}</span>` : ""}
          </div>
          <div class="rich-card-body">
            <div class="rich-meta">
              <div class="rich-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</div>
              <div class="rich-sub">${escapeHtml([v.subtitle, v.audioLabel].filter(Boolean).join(" · ") || "ARTE.tv")}</div>
            </div>
          </div>
        </div>
      `
      )
      .join("");

    grid.querySelectorAll(".rich-card").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const v = videos[Number(card.dataset.arteIdx)];
        if (!v) return;
        if (ev.target.closest("[data-arte-q]")) {
          ev.stopPropagation();
          handleEnqueue({
            type: "arte",
            id: v.id,
            name: v.subtitle ? `${v.title} — ${v.subtitle}` : v.title,
            group: "ARTE.tv",
            logo: v.thumbnail || "",
            url: v.url,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "arte",
          target: v.id,
          label: v.title,
        });
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur ARTE.tv : ${escapeHtml(err.message)}</div>`;
  }
}

export async function handlePlayDebridItem({ torrentId = "", fileId = "", linkUrl = "", title = "" }) {
  const payload = { torrentId, fileId, linkUrl, title };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }
  showToast(`Débridage HTTPS et lancement de ${title || "la vidéo"}…`);
  try {
    const data = await api("/api/debrid/play", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.status = data.status;
    renderNowPlaying();
    showToast(`Lecture Cloud Debrid active : ${data.status?.channel?.name || title}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function loadDebridCloud() {
  const listEl = $("debridCloudList");
  const pill = $("debridAccountPill");
  listEl.innerHTML = `<div class="catalog-placeholder">Chargement de ton cloud Debrid…</div>`;
  try {
    const params = new URLSearchParams({ q: state.debrid.q || "" });
    const data = await api(`/api/debrid/cloud?${params.toString()}`);
    state.debrid.loaded = true;
    const acc = data.account || {};

    if (!acc.connected) {
      if (pill) {
        pill.textContent = acc.error ? "Clé invalide" : "Non configuré";
        pill.style.color = acc.error ? "#fda4af" : "";
      }
      listEl.innerHTML = `<div class="catalog-placeholder">${
        acc.error
          ? `Erreur débrideur : ${escapeHtml(acc.error)}`
          : `Aucun débrideur configuré. Clique sur <strong>🔑 Clé API</strong> pour lier ton compte <strong>Real-Debrid</strong>, <strong>AllDebrid</strong> ou <strong>TorBox</strong> (lecture HTTPS directe depuis ton cloud, 0 P2P sur ton PC).`
      }</div>`;
      return;
    }

    if (pill) {
      const expStr = acc.expiresAt ? ` · exp. ${new Date(acc.expiresAt).toLocaleDateString("fr-FR")}` : "";
      pill.textContent = `${acc.providerLabel || acc.provider} · ${acc.username}${expStr}`;
      pill.style.color = "#6ee7b7";
    }

    const items = data.items || [];
    if (!items.length) {
      listEl.innerHTML = `<div class="catalog-placeholder">${
        state.debrid.q
          ? "Aucun fichier correspondant dans ton cloud."
          : "Ton cloud Debrid est vide. Colle un lien <code>magnet:?xt=...</code> ci-dessus pour l'ajouter et le diffuser en 1080p !"
      }</div>`;
      return;
    }

    listEl.innerHTML = items
      .map(
        (it, idx) => `
        <div class="debrid-item-card" data-db-idx="${idx}">
          <div class="debrid-item-info">
            <div class="debrid-item-title">${escapeHtml(it.name)}</div>
            <div class="debrid-item-sub">
              <span class="debrid-status-pill${it.ready ? "" : " pending"}">${
                it.ready ? "⚡ Prêt (Cache)" : `${escapeHtml(it.status)} · ${it.progress}%`
              }</span>
              <span>${escapeHtml(it.sizeText || "")}</span>
            </div>
          </div>
          <div class="debrid-item-actions">
            ${
              it.ready
                ? `<button type="button" class="btn btn-primary btn-xs" data-db-play="${idx}">▶ Lire</button>
                   <button type="button" class="btn btn-secondary btn-xs" data-db-q="${idx}" title="Ajouter à la file">+</button>`
                : ""
            }
            <button type="button" class="btn btn-danger-soft btn-xs" data-db-del="${idx}" title="Supprimer du cloud">✕</button>
          </div>
        </div>
      `
      )
      .join("");

    listEl.querySelectorAll("[data-db-play]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const it = items[Number(btn.dataset.dbPlay)];
        if (!it) return;
        handlePlayDebridItem({ torrentId: it.id, title: it.name });
      });
    });

    listEl.querySelectorAll("[data-db-q]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const it = items[Number(btn.dataset.dbQ)];
        if (!it) return;
        handleEnqueue({
          type: "debrid",
          id: it.id,
          torrentId: it.id,
          name: it.name,
          group: "Cloud Debrid",
        });
      });
    });

    listEl.querySelectorAll("[data-db-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const it = items[Number(btn.dataset.dbDel)];
        if (!it) return;
        try {
          await api(`/api/debrid/cloud/${encodeURIComponent(it.id)}`, { method: "DELETE" });
          showToast("Supprimé du cloud Debrid", "success");
          loadDebridCloud();
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="catalog-placeholder">Erreur Cloud Debrid : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadAnimeIptvFeed({ reset = true } = {}) {
  const grid = $("animeIptvGrid");
  if (reset) {
    state.anime.offset = 0;
    state.anime.items = [];
    grid.innerHTML = `<div class="catalog-placeholder">Chargement de tes animes IPTV…</div>`;
  }

  try {
    const params = new URLSearchParams({
      q: state.anime.q || "",
      kind: state.anime.kind || "all",
      lang: state.anime.lang || "all",
      includeAnimation: state.anime.includeAnimation ? "1" : "0",
      category: state.anime.category || "",
      favoritesOnly: state.anime.favoritesOnly ? "1" : "0",
      offset: String(state.anime.offset),
      limit: String(state.anime.limit),
    });
    const data = await api(`/api/media/anime/iptv?${params.toString()}`);
    state.anime.loaded = true;
    state.anime.total = data.total || 0;
    state.anime.hasMore = Boolean(data.hasMore);
    state.anime.categories = data.categories || [];
    state.anime.items = reset ? data.items || [] : [...state.anime.items, ...(data.items || [])];

    // Met à jour le badge résumé
    const badge = $("animeCounterBadge");
    if (badge) {
      badge.textContent = `${formatNumber(data.seriesCount || 0)} séries · ${formatNumber(data.vodCount || 0)} films`;
    }

    // Met à jour le sélecteur de catégories Animes
    const sel = $("animeIptvCategorySelect");
    const curCat = state.anime.category || "";
    sel.innerHTML =
      `<option value="">Toutes catégories Animes (${formatNumber((data.seriesCount || 0) + (data.vodCount || 0))})</option>` +
      state.anime.categories
        .map(
          (c) =>
            `<option value="${escapeHtml(c.name)}" ${c.name === curCat ? "selected" : ""}>${escapeHtml(c.name)} (${c.count})</option>`
        )
        .join("");

    renderAnimeIptvGrid(!reset);
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder">Erreur Animes IPTV : ${escapeHtml(err.message)}</div>`;
  }
}

export function renderAnimeIptvGrid(append = false) {
  const grid = $("animeIptvGrid");
  const { items, total, hasMore } = state.anime;
  const activeChannelId = state.status?.channel?.id ? String(state.status.channel.id) : null;

  if (!append) grid.innerHTML = "";

  if (items.length === 0 && !append) {
    grid.innerHTML = `<div class="catalog-placeholder">${
      state.anime.favoritesOnly
        ? "Aucun anime en favori pour le moment."
        : "Aucun anime trouvé dans ton IPTV avec ces filtres. Essaie d'activer <strong>+ Animation</strong> ou bascule sur <strong>YouTube Officiel</strong>."
    }</div>`;
  } else {
    const frag = document.createDocumentFragment();
    const startIdx = append ? grid.children.length : 0;

    for (let i = startIdx; i < items.length; i++) {
      const item = items[i];
      const isFav = state.favorites.has(item.key);
      const isPlaying = activeChannelId === String(item.id);

      const tile = document.createElement("div");
      tile.className = `media-tile${isPlaying ? " playing" : ""}`;

      const thumbContent = item.logo
        ? `<img src="${escapeHtml(item.logo)}" loading="lazy" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='block';" /><span class="media-monogram" style="display:none">${escapeHtml(getMonogram(item.name))}</span>`
        : `<span class="media-monogram">${escapeHtml(getMonogram(item.name))}</span>`;

      const queueBtnHtml =
        item.type !== "series"
          ? `<button class="tile-queue-btn" title="Ajouter à la file d'attente">+</button>`
          : "";

      const kindPill = `<span class="anime-mini-badge${item.type === "series" ? " series" : ""}">${
        item.type === "series" ? "Série" : "Film"
      }</span>`;
      const langPill = item.langTag
        ? `<span class="anime-mini-badge${item.langTag === "VOSTFR" ? " vostfr" : ""}">${escapeHtml(item.langTag)}</span>`
        : "";

      tile.innerHTML = `
        <div class="media-thumb vod-cover">
          ${thumbContent}
          <button class="tile-info-btn" title="Fiche AniList & Bande-annonce">ℹ️</button>
          ${queueBtnHtml}
          <button class="tile-fav-btn${isFav ? " active" : ""}" data-fav-key="${escapeHtml(item.key)}" title="Favori">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
          </button>
          <div class="anime-tile-badges">${kindPill}${langPill}</div>
          <div class="media-play-overlay">
            <div class="play-circle">
              <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4" /></svg>
            </div>
          </div>
        </div>
        <div class="media-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
      `;

      tile.addEventListener("click", (ev) => {
        if (ev.target.closest(".tile-info-btn")) {
          ev.stopPropagation();
          openMediaDetailsModal({
            title: item.name,
            type: "anime",
            poster: item.logo,
            group: item.group || "Anime",
            onPlay: () => {
              if (item.type === "series") openSeriesModal(item);
              else handlePlayMedia({ type: item.type, id: item.id, name: item.name });
            },
          });
          return;
        }
        if (ev.target.closest(".tile-queue-btn")) {
          ev.stopPropagation();
          handleEnqueue({
            type: item.type,
            id: item.id,
            name: item.name,
            group: item.group,
            logo: item.logo,
          });
          return;
        }
        const favBtn = ev.target.closest(".tile-fav-btn");
        if (favBtn) {
          ev.stopPropagation();
          handleToggleFavorite(favBtn.dataset.favKey, favBtn);
          return;
        }
        if (item.type === "series") {
          openSeriesModal(item);
        } else {
          handlePlayMedia({ type: item.type, id: item.id, name: item.name });
        }
      });

      frag.appendChild(tile);
    }

    grid.appendChild(frag);
  }

  $("animeIptvCounter").textContent = `${formatNumber(items.length)} / ${formatNumber(total)}`;
  $("animeLoadMoreBtn").classList.toggle("hidden", !hasMore);
}

export async function loadAnimeOfficialFeed() {
  const grid = $("animeOfficialGrid");
  const isFtv = state.anime.source === "francetv";
  $("animeYtChannelBar").classList.toggle("hidden", isFtv);
  grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Chargement des épisodes officiels…</div>`;

  try {
    const params = new URLSearchParams({
      source: isFtv ? "francetv" : "youtube",
      channel: state.anime.ytChannel || "adn",
      q: state.anime.officialQ || "",
    });
    const data = await api(`/api/media/anime/official?${params.toString()}`);
    const videos = data.videos || [];

    if (!videos.length) {
      grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">${
        isFtv
          ? "Aucun programme France.tv trouvé. Essaie un mot-clé ou colle directement un lien <code>france.tv/...</code>."
          : "Aucun épisode officiel trouvé pour cette recherche."
      }</div>`;
      return;
    }

    grid.innerHTML = videos
      .map(
        (v, idx) => `
        <div class="rich-card" data-anoff-idx="${idx}">
          <div class="rich-thumb">
            ${
              v.thumbnail
                ? `<img src="${escapeHtml(v.thumbnail)}" loading="lazy" alt="" />`
                : `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--text-muted);font-weight:700">${isFtv ? "France.tv" : "YouTube"}</div>`
            }
            <button class="tile-queue-btn" data-anoff-q="${idx}" title="Ajouter à la file">+</button>
            ${v.durationText ? `<span class="rich-thumb-badge">${escapeHtml(v.durationText)}</span>` : ""}
          </div>
          <div class="rich-card-body">
            <div class="rich-meta">
              <div class="rich-title" title="${escapeHtml(v.title)}">${escapeHtml(v.title)}</div>
              <div class="rich-sub">${escapeHtml([v.channelName, v.viewsText].filter(Boolean).join(" · "))}</div>
            </div>
          </div>
        </div>
      `
      )
      .join("");

    grid.querySelectorAll(".rich-card").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const v = videos[Number(card.dataset.anoffIdx)];
        if (!v) return;
        const platform = isFtv ? "francetv" : "youtube";
        const target = isFtv ? v.url : v.id;
        if (ev.target.closest("[data-anoff-q]")) {
          ev.stopPropagation();
          handleEnqueue({
            type: platform,
            id: v.id,
            name: v.title,
            group: isFtv ? "France.tv" : v.channelName || "YouTube Officiel",
            logo: v.thumbnail || "",
            url: v.url,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform,
          target,
          meta: v,
          label: v.title,
        });
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadKickFeed() {
  const grid = $("kickGrid");
  const label = $("kickSectionLabel");
  grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Chargement Kick…</div>`;

  try {
    const params = new URLSearchParams({
      q: state.kick.q || "",
      category: state.kick.category || "",
      lang: state.kick.lang ?? "fr",
      view: state.kick.view || "browse",
    });
    const data = await api(`/api/media/kick?${params.toString()}`);
    state.kick.loaded = true;
    const channels = data.channels || [];
    const favIds = new Set((state.mediaFavorites.kick || []).map((f) => String(f.id)));

    if (state.kick.view === "favorites") label.textContent = "CHAÎNES KICK FAVORITES";
    else if (state.kick.view === "history") label.textContent = "HISTORIQUE KICK";
    else if (state.kick.q) label.textContent = `RÉSULTATS KICK (${channels.length})`;
    else if (state.kick.category) label.textContent = `KICK · ${state.kick.category.toUpperCase()}`;
    else label.textContent = state.kick.lang === "fr" ? "LIVES KICK FR LES PLUS REGARDÉS" : "LIVES KICK MONDE";

    if (!channels.length) {
      grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">${
        state.kick.view === "favorites"
          ? "Aucune chaîne Kick en favori."
          : state.kick.view === "history"
            ? "Aucun live Kick regardé pour l'instant."
            : "Aucune chaîne Kick trouvée."
      }</div>`;
      return;
    }

    grid.innerHTML = channels
      .map((ch, idx) => {
        const isFav = favIds.has(String(ch.id));
        const badge = ch.isLive
          ? `<span class="rich-thumb-badge live"><span class="live-dot" style="background:#53fc18"></span>${escapeHtml(ch.viewersText || "LIVE")}</span>`
          : `<span class="rich-thumb-badge offline">Hors ligne</span>`;
        const thumb = ch.thumbnail
          ? `<img src="${escapeHtml(ch.thumbnail)}" loading="lazy" alt="" />`
          : `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--text-muted);font-weight:700">${escapeHtml(getMonogram(ch.name))}</div>`;
        const avatar = ch.avatar
          ? `<img class="rich-avatar" src="${escapeHtml(ch.avatar)}" loading="lazy" alt="" />`
          : `<div class="rich-avatar" style="display:grid;place-items:center;font-size:11px;font-weight:700">${escapeHtml(getMonogram(ch.name))}</div>`;

        return `
          <div class="rich-card" data-kick-idx="${idx}">
            <div class="rich-thumb">
              ${thumb}
              <button class="tile-queue-btn" data-kick-q="${idx}" title="Ajouter à la file">+</button>
              <button class="tile-fav-btn${isFav ? " active" : ""}" data-kick-fav="${idx}" title="Favori">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
              </button>
              ${badge}
            </div>
            <div class="rich-card-body">
              ${avatar}
              <div class="rich-meta">
                <div class="rich-title" title="${escapeHtml(ch.title || ch.name)}">${escapeHtml(ch.name)}</div>
                <div class="rich-sub" title="${escapeHtml(ch.title)}">${escapeHtml(ch.title || ch.game || "Kick")}</div>
                <div class="rich-sub">${escapeHtml(ch.game || "")}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".rich-card").forEach((card) => {
      card.addEventListener("click", (ev) => {
        const ch = channels[Number(card.dataset.kickIdx)];
        if (!ch) return;
        const favBtn = ev.target.closest("[data-kick-fav]");
        if (favBtn) {
          ev.stopPropagation();
          handleToggleMediaFavorite("kick", ch, favBtn);
          return;
        }
        if (ev.target.closest("[data-kick-q]")) {
          ev.stopPropagation();
          handleEnqueue({
            type: "kick",
            id: ch.slug || ch.id,
            name: `${ch.name} (Kick)`,
            group: `Kick · ${ch.game || "Live"}`,
            logo: ch.thumbnail || ch.avatar || "",
            url: ch.url,
          });
          return;
        }
        handlePlayPlatformMedia({
          platform: "kick",
          target: ch.slug || ch.url || ch.id,
          meta: ch,
          label: `${ch.name} (Kick)`,
        });
      });
    });
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur Kick : ${escapeHtml(err.message)}</div>`;
  }
}

export async function loadClipsHistory() {
  const grid = $("clipsHistoryGrid");
  try {
    const data = await api("/api/media/clips");
    state.clips.loaded = true;
    renderClipsHistoryGrid(data.history || []);
  } catch (err) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Erreur : ${escapeHtml(err.message)}</div>`;
  }
}

export function renderClipsHistoryGrid(list) {
  const grid = $("clipsHistoryGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="catalog-placeholder" style="grid-column:1/-1">Aucun clip lancé récemment. Colle un ou plusieurs liens TikTok, X, Reddit, Instagram ou Twitch Clips ci-dessus !</div>`;
    return;
  }
  grid.innerHTML = list
    .map(
      (c, idx) => `
      <div class="rich-card" data-clip-idx="${idx}">
        <div class="rich-thumb">
          ${
            c.thumbnail
              ? `<img src="${escapeHtml(c.thumbnail)}" loading="lazy" alt="" />`
              : `<div style="width:100%;height:100%;display:grid;place-items:center;color:var(--text-muted);font-weight:700">${escapeHtml(c.platform || "CLIP")}</div>`
          }
          <button class="tile-queue-btn" data-clip-q="${idx}" title="Ajouter à la file">+</button>
          <span class="rich-thumb-badge">${escapeHtml(c.durationText || c.platform || "Clip")}</span>
        </div>
        <div class="rich-card-body">
          <div class="rich-meta">
            <div class="rich-title" title="${escapeHtml(c.title)}">${escapeHtml(c.title)}</div>
            <div class="rich-sub">${escapeHtml(c.platform || "Clip Web")}</div>
          </div>
        </div>
      </div>
    `
    )
    .join("");

  grid.querySelectorAll(".rich-card").forEach((card) => {
    card.addEventListener("click", (ev) => {
      const c = list[Number(card.dataset.clipIdx)];
      if (!c) return;
      if (ev.target.closest("[data-clip-q]")) {
        ev.stopPropagation();
        handleEnqueue({
          type: "clip",
          id: c.url,
          name: c.title,
          group: c.platform || "Clip",
          logo: c.thumbnail || "",
          url: c.url,
        });
        return;
      }
      handlePlayPlatformMedia({
        platform: "clip",
        target: c.url,
        label: c.title,
      });
    });
  });
}

export async function submitClipsBatch(mode = "play") {
  const raw = $("clipsUrlsInput").value;
  const urls = raw
    .split(/[\r\n\s]+/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u));
  if (!urls.length) {
    showToast("Colle au moins un lien vidéo valide (https://…).", "error");
    return;
  }

  const payload = { urls, mode };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }

  showToast(
    mode === "queue"
      ? `Ajout de ${urls.length} clip(s) à la file…`
      : `Résolution et lancement du clip${urls.length > 1 ? ` (+${urls.length - 1} en file)` : ""}…`
  );
  try {
    const data = await api("/api/media/clips/batch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    $("clipsUrlsInput").value = "";
    if (data.status) {
      state.status = data.status;
      renderNowPlaying();
    }
    if (data.queue) {
      state.queue = data.queue;
      renderQueue();
    }
    if (data.history) {
      renderClipsHistoryGrid(data.history);
    }
    showToast(
      mode === "queue"
        ? `${urls.length} clip(s) ajoutés à la file !`
        : `Lecture active : ${data.status?.channel?.name || "Clip"}`,
      "success"
    );
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function loadLocalLibrary({ force = false } = {}) {
  const listEl = $("localFilesList");
  listEl.innerHTML = `<div class="catalog-placeholder">Scan de tes dossiers locaux…</div>`;
  try {
    const params = new URLSearchParams({
      q: state.local.q || "",
      folder: state.local.folder || "",
      force: force ? "1" : "0",
    });
    const data = await api(`/api/local/library?${params.toString()}`);
    state.local.loaded = true;
    renderLocalLibrary(data);
  } catch (err) {
    listEl.innerHTML = `<div class="catalog-placeholder">Erreur Vidéothèque locale : ${escapeHtml(err.message)}</div>`;
  }
}

export function renderLocalLibrary(data) {
  const folders = data.folders || [];
  const groups = data.groups || [];
  const files = data.files || [];

  $("localCountBadge").textContent = `${formatNumber(data.total || 0)} vidéo${(data.total || 0) > 1 ? "s" : ""}`;

  // Chips des dossiers scannés
  const pillsEl = $("localFoldersPills");
  if (!folders.length) {
    pillsEl.innerHTML = `<span class="muted-text" style="font-size:12px">Aucun dossier configuré. Ajoute le chemin d'un dossier de vidéos ci-dessus.</span>`;
  } else {
    pillsEl.innerHTML = folders
      .map(
        (fp, idx) => `
        <span class="local-folder-chip" title="${escapeHtml(fp)}">
          <span>📂 ${escapeHtml(fp)}</span>
          <button type="button" data-local-rm-folder="${idx}" title="Retirer ce dossier">✕</button>
        </span>
      `
      )
      .join("");
    pillsEl.querySelectorAll("[data-local-rm-folder]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const fp = folders[Number(btn.dataset.localRmFolder)];
        if (!fp) return;
        try {
          const res = await api("/api/local/folders/remove", {
            method: "POST",
            body: JSON.stringify({ path: fp }),
          });
          renderLocalLibrary(res);
          showToast("Dossier retiré", "success");
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });
  }

  // Dropdown sous-dossiers
  const sel = $("localGroupSelect");
  const curGrp = state.local.folder || "";
  sel.innerHTML =
    `<option value="">Tous les dossiers (${formatNumber(data.total || 0)})</option>` +
    groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.name)}" ${g.name === curGrp ? "selected" : ""}>${escapeHtml(g.name)} (${g.count})</option>`
      )
      .join("");

  const listEl = $("localFilesList");
  if (!files.length) {
    listEl.innerHTML = `<div class="catalog-placeholder">Aucune vidéo (.mp4, .mkv, .webm, .mov, .avi…) trouvée dans tes dossiers sélectionnés.</div>`;
    return;
  }

  listEl.innerHTML = files
    .map(
      (f, idx) => `
      <div class="debrid-item-card" data-loc-idx="${idx}">
        <div class="debrid-item-info">
          <div class="debrid-item-title">${escapeHtml(f.name)}</div>
          <div class="debrid-item-sub">
            <span class="debrid-status-pill">${escapeHtml(f.ext)}</span>
            <span>📂 ${escapeHtml(f.folderLabel)}</span>
            <span>· ${escapeHtml(f.sizeText)}</span>
          </div>
        </div>
        <div class="debrid-item-actions">
          <button type="button" class="btn btn-primary btn-xs" data-loc-play="${idx}">▶ Lire</button>
          <button type="button" class="btn btn-secondary btn-xs" data-loc-q="${idx}" title="Ajouter à la file">+</button>
        </div>
      </div>
    `
    )
    .join("");

  listEl.querySelectorAll("[data-loc-play]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = files[Number(btn.dataset.locPlay)];
      if (f) handlePlayLocalFile(f);
    });
  });

  listEl.querySelectorAll("[data-loc-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = files[Number(btn.dataset.locQ)];
      if (!f) return;
      handleEnqueue({
        type: "local",
        id: f.id,
        name: f.name,
        group: `Local · ${f.folderLabel}`,
      });
    });
  });
}

export async function handlePlayLocalFile(file) {
  const payload = { fileId: file.id };
  if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
    payload.guildId = state.selectedVoiceTarget.guildId;
    payload.channelId = state.selectedVoiceTarget.channelId;
  }
  showToast(`Lancement local : ${file.name}…`);
  try {
    const data = await api("/api/local/play", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.status = data.status;
    renderNowPlaying();
    showToast(`Lecture locale active : ${file.name}`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

/* Catalogue IPTV (Live / VOD / Séries), modales Séries & EPG, profils multi-sources */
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
  renderSubscription,
  renderCatalogCounts,
  renderCategoriesSelect,
  renderNowPlaying,
  handlePlayMedia,
  handleEnqueue,
} from "./playbackRender.js?v=20261124b";

export function renderIptvProfiles() {
  const container = $("iptvProfilesList");
  if (!container) return;
  const profiles = state.iptvProfiles || [];
  const anyActive = profiles.some((p) => p.active);

  let html = `
    <div class="access-item">
      <div class="access-item-left">
        <div class="access-item-top">
          <strong>Configuration .env (par défaut)</strong>
          ${!anyActive ? `<span class="role-badge owner">Actif</span>` : ""}
        </div>
        <span class="muted-text">Source principale définie dans votre fichier .env</span>
      </div>
      ${
        anyActive
          ? `<button type="button" class="btn btn-secondary btn-sm" data-prof-activate="default">Activer</button>`
          : `<span class="muted-text">En cours</span>`
      }
    </div>
  `;

  for (const p of profiles) {
    const desc =
      p.mode === "m3u"
        ? `M3U · ${p.m3uUrlMasked || "Playlist"}`
        : `Xtream · ${p.xtreamHost} (${p.xtreamUsername})`;
    html += `
      <div class="access-item">
        <div class="access-item-left">
          <div class="access-item-top">
            <strong>${escapeHtml(p.name)}</strong>
            ${p.active ? `<span class="role-badge owner">Actif</span>` : `<span class="role-badge user">${p.mode.toUpperCase()}</span>`}
          </div>
          <span class="muted-text">${escapeHtml(desc)}</span>
        </div>
        <div style="display:flex;gap:6px">
          ${
            !p.active
              ? `<button type="button" class="btn btn-primary btn-sm" data-prof-activate="${escapeHtml(p.id)}">Activer</button>`
              : ""
          }
          <button type="button" class="btn btn-danger-soft btn-sm" data-prof-del="${escapeHtml(p.id)}">Supprimer</button>
        </div>
      </div>
    `;
  }

  container.innerHTML = html;

  container.querySelectorAll("[data-prof-activate]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.profActivate;
      showToast("Basculement de la source IPTV…");
      try {
        const data = await api(`/api/iptv-profiles/${encodeURIComponent(id)}/activate`, {
          method: "POST",
        });
        state.iptvProfiles = data.profiles || [];
        state.counts = data.counts || state.counts;
        if (data.subscription) state.subscription = data.subscription;
        renderIptvProfiles();
        renderCatalogCounts();
        renderSubscription();
        await fetchCatalog({ reset: true });
        showToast("Source IPTV basculée avec succès !", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  container.querySelectorAll("[data-prof-del]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const data = await api(`/api/iptv-profiles/${encodeURIComponent(btn.dataset.profDel)}`, {
          method: "DELETE",
        });
        state.iptvProfiles = data.profiles || [];
        renderIptvProfiles();
        showToast("Profil supprimé", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });
}

export function renderCatalogGrid(append = false) {
  const grid = $("catalogGrid");
  const { items, total, hasMore, type } = state.catalog;
  const activeChannelId = state.status?.channel?.id ? String(state.status.channel.id) : null;
  const activeType = state.status?.channel?.type || "live";

  if (!append) {
    grid.innerHTML = "";
  }

  if (items.length === 0 && !append) {
    grid.innerHTML = `<div class="catalog-placeholder">${
      state.catalog.favoritesOnly
        ? "Aucun favori enregistré dans cette section. Cliquez sur ★ sur une chaîne pour l'ajouter."
        : "Aucun résultat trouvé."
    }</div>`;
  } else {
    const frag = document.createDocumentFragment();
    const startIdx = append ? grid.children.length : 0;

    for (let i = startIdx; i < items.length; i++) {
      const item = items[i];
      const isFav = state.favorites.has(item.key);
      const isPlaying = activeChannelId === String(item.id) && activeType === item.type;

      const tile = document.createElement("div");
      tile.className = `media-tile${isPlaying ? " playing" : ""}`;
      tile.dataset.id = item.id;
      tile.dataset.type = item.type;
      tile.dataset.key = item.key;

      const thumbClass = type === "live" ? "media-thumb" : "media-thumb vod-cover";
      const thumbContent = item.logo
        ? `<img src="${escapeHtml(item.logo)}" loading="lazy" alt="" onerror="this.style.display='none';this.nextElementSibling.style.display='block';" /><span class="media-monogram" style="display:none">${escapeHtml(getMonogram(item.name))}</span>`
        : `<span class="media-monogram">${escapeHtml(getMonogram(item.name))}</span>`;

      const queueBtnHtml =
        item.type !== "series"
          ? `<button class="tile-queue-btn" title="Ajouter à la file d'attente">+</button>`
          : "";

      const epgBtnHtml =
        item.type === "live"
          ? `<button class="tile-epg-btn" data-epg-id="${escapeHtml(item.id)}" title="Guide TV (EPG)">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
            </button>`
          : `<button class="tile-info-btn" title="Fiche détaillée & Bande-annonce">ℹ️</button>`;

      tile.innerHTML = `
        <div class="${thumbClass}">
          ${thumbContent}
          ${queueBtnHtml}
          ${epgBtnHtml}
          <button class="tile-fav-btn${isFav ? " active" : ""}" data-fav-key="${escapeHtml(item.key)}" title="Favori">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
          </button>
          <div class="media-play-overlay">
            <div class="play-circle">
              <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4" /></svg>
            </div>
          </div>
        </div>
        <div class="media-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
      `;

      tile.addEventListener("click", (ev) => {
        const qBtn = ev.target.closest(".tile-queue-btn");
        if (qBtn) {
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
        const epgBtn = ev.target.closest(".tile-epg-btn");
        if (epgBtn) {
          ev.stopPropagation();
          openEpgModal(item);
          return;
        }
        const infoBtn = ev.target.closest(".tile-info-btn");
        if (infoBtn) {
          ev.stopPropagation();
          openMediaDetailsModal({
            title: item.name,
            type: item.type,
            poster: item.logo,
            group: item.group,
            onPlay: () => {
              if (item.type === "series") openSeriesModal(item);
              else handlePlayMedia({ type: item.type, id: item.id, name: item.name });
            },
          });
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

  $("catalogCounter").textContent = `${formatNumber(items.length)} / ${formatNumber(total)}`;
  $("loadMoreBtn").classList.toggle("hidden", !hasMore);
}

export async function fetchCatalog({ reset = true } = {}) {
  if (state.catalog.loading) return;
  state.catalog.loading = true;

  if (reset) {
    state.catalog.offset = 0;
    $("catalogGrid").innerHTML = `<div class="catalog-placeholder">Chargement…</div>`;
  }

  try {
    const params = new URLSearchParams({
      type: state.catalog.type,
      q: state.catalog.q,
      category: state.catalog.category,
      favoritesOnly: state.catalog.favoritesOnly ? "1" : "0",
      offset: String(state.catalog.offset),
      limit: String(state.catalog.limit),
    });

    const data = await api(`/api/catalog?${params.toString()}`);
    state.counts = data.counts || state.counts;
    state.catalog.total = data.total;
    state.catalog.hasMore = data.hasMore;
    state.catalog.categories = data.categories || [];
    state.catalog.items = reset ? data.items : [...state.catalog.items, ...data.items];

    renderCatalogCounts();
    if (reset) renderCategoriesSelect();
    renderCatalogGrid(!reset);
  } catch (err) {
    $("catalogGrid").innerHTML = `<div class="catalog-placeholder">Erreur : ${escapeHtml(err.message)}</div>`;
    showToast(err.message, "error");
  } finally {
    state.catalog.loading = false;
  }
}

export async function handleToggleFavorite(key, btnEl) {
  try {
    const data = await api("/api/favorites/toggle", {
      method: "POST",
      body: JSON.stringify({ key }),
    });
    state.favorites = new Set(data.favorites);
    if (btnEl) {
      btnEl.classList.toggle("active", data.favorited);
    }
    if (state.catalog.favoritesOnly) {
      fetchCatalog({ reset: true });
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

export async function openSeriesModal(seriesItem) {
  $("seriesModal").classList.remove("hidden");
  $("seriesModalTitle").textContent = seriesItem.name;
  $("seriesModalPlot").textContent = "Chargement des saisons et épisodes…";
  $("seriesSeasonsBar").innerHTML = "";
  $("seriesEpisodesList").innerHTML = "";

  try {
    const info = await api(`/api/series/${encodeURIComponent(seriesItem.id)}`);
    state.seriesModalData = info;
    $("seriesModalTitle").textContent = info.name;
    $("seriesModalPlot").textContent = info.plot || "Choisissez un épisode à diffuser dans Discord.";

    if (!info.seasons?.length) {
      $("seriesEpisodesList").innerHTML = `<div class="muted-text">Aucun épisode disponible.</div>`;
      return;
    }

    renderSeriesSeason(0);
  } catch (err) {
    $("seriesModalPlot").textContent = `Erreur : ${err.message}`;
  }
}

export function renderSeriesSeason(seasonIdx) {
  const info = state.seriesModalData;
  if (!info) return;

  $("seriesSeasonsBar").innerHTML = info.seasons
    .map(
      (s, i) =>
        `<button class="season-pill${i === seasonIdx ? " active" : ""}" data-sidx="${i}">Saison ${escapeHtml(s.season)}</button>`
    )
    .join("");

  $("seriesSeasonsBar").querySelectorAll(".season-pill").forEach((btn) => {
    btn.addEventListener("click", () => renderSeriesSeason(Number(btn.dataset.sidx)));
  });

  const seasonObj = info.seasons[seasonIdx];
  const episodes = seasonObj?.episodes || [];
  $("seriesEpisodesList").innerHTML = episodes
    .map(
      (ep, idx) => `
      <div class="episode-row" data-ep-idx="${idx}">
        <div>
          <strong>Épisode ${escapeHtml(ep.episodeNum || idx + 1)} — ${escapeHtml(ep.title)}</strong>
          ${ep.duration ? `<div class="muted-text">${escapeHtml(ep.duration)}</div>` : ""}
        </div>
        <div class="episode-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ep-queue="${idx}" title="Ajouter à la file">+ File</button>
          <span class="btn btn-primary btn-sm">▶ Diffuser</span>
        </div>
      </div>
    `
    )
    .join("");

  const buildCtx = (idx) => ({
    seriesId: info.id,
    seriesName: info.name,
    season: seasonObj?.season || seasonIdx + 1,
    episodeIndex: idx,
    episodes: episodes.map((e) => ({
      id: e.id,
      title: e.title,
      url: e.url,
      group: info.name,
      logo: info.cover || "",
      episodeNum: e.episodeNum,
    })),
  });

  $("seriesEpisodesList").querySelectorAll(".episode-row").forEach((row) => {
    row.addEventListener("click", (ev) => {
      const idx = Number(row.dataset.epIdx);
      const ep = episodes[idx];
      const epName = `${info.name} — ${ep.title}`;
      const qBtn = ev.target.closest("[data-ep-queue]");
      if (qBtn) {
        ev.stopPropagation();
        handleEnqueue({
          type: "episode",
          id: ep.id,
          seriesId: info.id,
          name: epName,
          group: info.name,
          logo: info.cover || "",
          episode: { id: ep.id, seriesId: info.id, title: ep.title },
        });
        return;
      }
      $("seriesModal").classList.add("hidden");
      handlePlayMedia({
        type: "episode",
        seriesId: info.id,
        episode: { id: ep.id, seriesId: info.id, title: ep.title, group: info.name, logo: info.cover || "" },
        name: epName,
      });
    });
  });
}

export async function openEpgModal(channelItem) {
  state.epgModalChannel = channelItem;
  $("epgModal").classList.remove("hidden");
  $("epgModalTitle").textContent = `Guide TV — ${channelItem.name}`;
  $("epgModalSub").textContent = channelItem.group || "Live TV";
  $("epgModalList").innerHTML = `<div class="muted-text">Chargement du programme…</div>`;

  try {
    const epg = await api(`/api/epg/${encodeURIComponent(channelItem.id)}`);
    if (!epg.listings || epg.listings.length === 0) {
      $("epgModalList").innerHTML = `<div class="muted-text">Aucun programme EPG fourni par votre serveur IPTV pour cette chaîne.</div>`;
      return;
    }

    const fmtHour = (iso) => {
      if (!iso) return "";
      const d = new Date(iso);
      return Number.isNaN(d.getTime())
        ? ""
        : d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    };

    $("epgModalList").innerHTML = epg.listings
      .map(
        (item) => `
        <div class="epg-item${item.isCurrent ? " current" : ""}">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <strong>${escapeHtml(item.title)}</strong>
            <span class="muted-text mono">${escapeHtml(fmtHour(item.startIso))} – ${escapeHtml(fmtHour(item.stopIso))}</span>
          </div>
          ${item.description ? `<div class="muted-text">${escapeHtml(item.description)}</div>` : ""}
          ${
            item.isCurrent
              ? `<div class="epg-progress-track"><div class="epg-progress-fill" style="width:${item.progressPct}%"></div></div>`
              : ""
          }
        </div>
      `
      )
      .join("");
  } catch (err) {
    $("epgModalList").innerHTML = `<div class="muted-text">Erreur EPG : ${escapeHtml(err.message)}</div>`;
  }
}

/**
 * Ouvre la modale Fiche Média (synopsis, note, genres, durée) + lancement bande-annonce YouTube dans le vocal.
 */
export async function openMediaDetailsModal({ title, type = "vod", poster = "", group = "", onPlay = null } = {}) {
  const modal = $("mediaDetailsModal");
  if (!modal) return;
  modal.classList.remove("hidden");

  $("detailsModalTitle").textContent = title || "Fiche média";
  $("detailsModalSub").textContent = "Recherche synopsis & bande-annonce…";
  $("detailsMeta").textContent = "";
  $("detailsGenres").innerHTML = "";
  $("detailsSynopsis").textContent = "Chargement des métadonnées…";

  const posterEl = $("detailsPoster");
  if (poster) {
    posterEl.src = poster;
    posterEl.classList.remove("hidden");
  } else {
    posterEl.classList.add("hidden");
  }

  const trailerBtn = $("detailsTrailerBtn");
  const playBtn = $("detailsPlayBtn");
  trailerBtn.classList.add("hidden");
  trailerBtn.onclick = null;
  if (typeof onPlay === "function") {
    playBtn.classList.remove("hidden");
    playBtn.onclick = () => {
      modal.classList.add("hidden");
      onPlay();
    };
  } else {
    playBtn.classList.add("hidden");
    playBtn.onclick = null;
  }

  try {
    const params = new URLSearchParams({
      title: title || "",
      type,
      poster: poster || "",
      group: group || "",
    });
    const info = await api(`/api/media/details?${params.toString()}`);
    $("detailsModalTitle").textContent = info.title || title;
    $("detailsModalSub").textContent = [info.originalTitle, info.source].filter(Boolean).join(" · ");

    const metaParts = [info.year, info.durationText, info.rating ? `⭐ ${info.rating}` : ""].filter(Boolean);
    $("detailsMeta").textContent = metaParts.join("  ·  ");

    if (info.poster) {
      posterEl.src = info.poster;
      posterEl.classList.remove("hidden");
    }

    const genres = Array.isArray(info.genres) ? info.genres : [];
    $("detailsGenres").innerHTML = genres
      .map((g) => `<span class="details-genre-pill">${escapeHtml(g)}</span>`)
      .join("");
    $("detailsSynopsis").textContent = info.synopsis || "Aucun synopsis disponible.";

    if (info.trailer?.url) {
      trailerBtn.classList.remove("hidden");
      trailerBtn.textContent = "🎬 Lancer la bande-annonce dans le vocal";
      trailerBtn.onclick = async () => {
        trailerBtn.disabled = true;
        try {
          const body = { platform: "youtube", target: info.trailer.url };
          if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
            body.guildId = state.selectedVoiceTarget.guildId;
            body.channelId = state.selectedVoiceTarget.channelId;
          }
          const res = await api("/api/media/play", {
            method: "POST",
            body: JSON.stringify(body),
          });
          state.status = res.status;
          renderNowPlaying();
          modal.classList.add("hidden");
          showToast(`Bande-annonce lancée : ${info.title}`, "success");
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          trailerBtn.disabled = false;
        }
      };
    }
  } catch (err) {
    $("detailsModalSub").textContent = "Erreur";
    $("detailsSynopsis").textContent = `Impossible de charger la fiche : ${err.message}`;
  }
}

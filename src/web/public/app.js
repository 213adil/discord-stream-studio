/* ============================================================================
 * IPTV Localhost Control Panel — Frontend SPA (ES Modules natifs, zéro bundler)
 * ============================================================================ */
import {
  state,
  $,
  escapeHtml,
  formatUptime,
  getMonogram,
  showToast,
  copyToClipboard,
  api,
  showLoginScreen,
  hideLoginScreen,
} from "./js/core.js?v=20261124b";
import {
  renderAuthSettings,
  renderBotHeader,
  renderNowPlaying,
  renderContinueWatching,
  renderQueue,
  renderSavedPlaylists,
  renderAutomation,
  renderVoicePanel,
  renderSubscription,
  renderCatalogCounts,
  renderAccessList,
  renderSettingsForm,
  renderEvents,
  appendLogEntry,
  renderAllLogs,
  renderMediaAccountBadges,
  handlePlayMedia,
  handlePlayCustomUrl,
  handleEnqueue,
} from "./js/playbackRender.js?v=20261213a";
import {
  renderIptvProfiles,
  fetchCatalog,
} from "./js/iptvCatalog.js?v=20261213a";
import {
  handlePlayPlatformMedia,
  loadTwitchFeed,
  loadYouTubeFeed,
  loadMusicFeed,
  loadRadioFeed,
  loadArteFeed,
  loadDebridCloud,
  loadAnimeIptvFeed,
  loadAnimeOfficialFeed,
  loadKickFeed,
  loadClipsHistory,
  renderClipsHistoryGrid,
  submitClipsBatch,
  loadLocalLibrary,
  renderLocalLibrary,
} from "./js/mediaFeeds.js?v=20261124b";
import {
  loadStatsDashboard,
  renderStatsDashboard,
  loadRemoteAccessCard,
  renderRemoteAccessCard,
} from "./js/statsAndRemote.js?v=20261124b";
import {
  applyUiTheme,
  initSavedUiTheme,
  toggleLivePreview,
  refreshLivePreview,
  stopLivePreview,
  renderRecorderState,
  handleToggleRecording,
  handleQuickClip,
  renderQuickDeck,
  pinCurrentStreamToDeck,
} from "./js/studioFeatures.js?v=20261124b";


let discordProfileCache = null;
let pendingAvatarDataUri = "";
let pendingBannerDataUri = "";


async function loadDiscordProfile() {
  try {
    const p = await api("/api/discord-profile");
    discordProfileCache = p;
    pendingAvatarDataUri = "";
    pendingBannerDataUri = "";

    $("dpGlobalName").value = p.globalName || "";
    $("dpPronouns").value = p.pronouns || "";
    $("dpBio").value = p.bio || "";
    $("dpStatus").value = p.status || "online";
    $("dpActivityType").value = p.idleActivityType || "WATCHING";
    $("dpActivityText").value = p.idleActivityText || "";
    $("dpAvatarUrl").value = "";
    $("dpBannerUrl").value = "";

    $("dpDisplayPreview").textContent = p.globalName || p.username || "Compte Discord";
    $("dpUsernamePreview").textContent = `@${p.username || "selfbot"}`;

    if (p.avatarUrl) {
      $("dpAvatarPreview").src = p.avatarUrl;
      $("dpAvatarPreview").classList.remove("hidden");
      $("dpAvatarFallback").classList.add("hidden");
    } else {
      $("dpAvatarPreview").classList.add("hidden");
      $("dpAvatarFallback").classList.remove("hidden");
      $("dpAvatarFallback").textContent = getMonogram(p.globalName || p.username || "TV");
    }

    $("dpBannerPreview").style.backgroundImage = p.bannerUrl ? `url("${p.bannerUrl}")` : "";

    const sel = $("dpGuildSelect");
    const guilds = p.guilds || [];
    sel.innerHTML =
      `<option value="">Serveur…</option>` +
      guilds
        .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`)
        .join("");
    $("dpGuildNick").value = "";
  } catch {
    // ignore si pas encore connecté
  }
}

function connectSse() {
  const dot = $("sseDot");
  if (state.sseSource) {
    try {
      state.sseSource.close();
    } catch {
      // ignore
    }
  }
  const es = new EventSource("/api/events/stream");
  state.sseSource = es;

  es.addEventListener("connected", () => {
    dot.classList.add("connected");
  });

  es.addEventListener("status", (ev) => {
    state.status = JSON.parse(ev.data);
    renderNowPlaying();
  });

  es.addEventListener("voice", (ev) => {
    state.voice = JSON.parse(ev.data);
    renderVoicePanel();
  });

  es.addEventListener("event", (ev) => {
    const item = JSON.parse(ev.data);
    state.events.unshift(item);
    if (state.events.length > 120) state.events.length = 120;
    renderEvents();
  });

  es.addEventListener("log", (ev) => {
    const entry = JSON.parse(ev.data);
    state.logs.push(entry);
    if (state.logs.length > 400) state.logs.shift();
    appendLogEntry(entry);
  });

  es.addEventListener("favorites", (ev) => {
    state.favorites = new Set(JSON.parse(ev.data));
  });

  es.addEventListener("access", (ev) => {
    state.accessList = JSON.parse(ev.data);
    renderAccessList();
  });

  es.addEventListener("queue", (ev) => {
    state.queue = JSON.parse(ev.data);
    renderQueue();
    renderNowPlaying();
  });

  es.addEventListener("history", (ev) => {
    state.history = JSON.parse(ev.data);
    renderContinueWatching();
  });

  es.addEventListener("automation", (ev) => {
    state.automation = JSON.parse(ev.data);
    renderAutomation();
    renderNowPlaying();
  });

  es.addEventListener("playlists", (ev) => {
    state.savedPlaylists = JSON.parse(ev.data);
    renderSavedPlaylists();
  });

  es.addEventListener("quickDeck", (ev) => {
    state.quickDeck = JSON.parse(ev.data);
    renderQuickDeck();
  });

  es.addEventListener("recorder", (ev) => {
    state.recorder = JSON.parse(ev.data);
    renderRecorderState();
  });

  es.onerror = () => {
    dot.classList.remove("connected");
  };
}

function switchTab(tabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `tab-${tabName}`);
  });
  document.querySelectorAll(".nav-item[data-tab-jump]").forEach((n) => {
    n.classList.toggle("active", n.dataset.tabJump === tabName);
  });
  $("sidebar").classList.remove("open");
  $("sidebarBackdrop").classList.add("hidden");
  if (tabName === "parametres") {
    loadDiscordProfile();
    loadRemoteAccessCard();
  } else if (tabName === "stats") {
    loadStatsDashboard();
  }
}

function bindEvents() {
  // Tabs & Sidebar navigation
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll(".nav-item[data-tab-jump]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tabJump));
  });

  // Mobile sidebar
  $("mobileMenuBtn").addEventListener("click", () => {
    $("sidebar").classList.toggle("open");
    $("sidebarBackdrop").classList.toggle("hidden");
  });
  $("sidebarBackdrop").addEventListener("click", () => {
    $("sidebar").classList.remove("open");
    $("sidebarBackdrop").classList.add("hidden");
  });

  // Catalog subtabs (IPTV + Twitch + YouTube + Musique)
  document.querySelectorAll(".subtab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".subtab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.catalogType;

      const isIptv = ["live", "vod", "series"].includes(mode);
      $("iptvBrowsePane").classList.toggle("hidden", !isIptv);
      $("iptvHeaderActions").classList.toggle("hidden", !isIptv);
      $("twitchBrowsePane").classList.toggle("hidden", mode !== "twitch");
      $("youtubeBrowsePane").classList.toggle("hidden", mode !== "youtube");
      $("musicBrowsePane").classList.toggle("hidden", mode !== "music");
      $("radioBrowsePane").classList.toggle("hidden", mode !== "radio");
      $("arteBrowsePane").classList.toggle("hidden", mode !== "arte");
      $("debridBrowsePane").classList.toggle("hidden", mode !== "debrid");
      $("animeBrowsePane").classList.toggle("hidden", mode !== "anime");
      $("kickBrowsePane").classList.toggle("hidden", mode !== "kick");
      $("clipsBrowsePane").classList.toggle("hidden", mode !== "clips");
      $("localBrowsePane").classList.toggle("hidden", mode !== "local");

      if (isIptv) {
        state.catalog.type = mode;
        state.catalog.category = "";
        state.catalog.q = "";
        $("catalogSearch").value = "";
        fetchCatalog({ reset: true });
      } else if (mode === "twitch") {
        if (!state.twitch.loaded) loadTwitchFeed();
      } else if (mode === "youtube") {
        if (!state.youtube.loaded) loadYouTubeFeed();
        $("youtubeSearchInput")?.focus();
      } else if (mode === "music") {
        if (!state.music.loaded) loadMusicFeed();
      } else if (mode === "radio") {
        if (!state.radio.loaded) loadRadioFeed();
      } else if (mode === "arte") {
        if (!state.arte.loaded) loadArteFeed();
      } else if (mode === "debrid") {
        loadDebridCloud();
      } else if (mode === "anime") {
        if (state.anime.source === "iptv") {
          if (!state.anime.loaded) loadAnimeIptvFeed({ reset: true });
        } else {
          loadAnimeOfficialFeed();
        }
      } else if (mode === "kick") {
        if (!state.kick.loaded) loadKickFeed();
      } else if (mode === "clips") {
        if (!state.clips.loaded) loadClipsHistory();
        $("clipsUrlsInput")?.focus();
      } else if (mode === "local") {
        loadLocalLibrary({ force: false });
      }
    });
  });

  // --- Twitch events ---
  let twTimer = null;
  $("twitchSearchInput").addEventListener("input", (e) => {
    clearTimeout(twTimer);
    twTimer = setTimeout(() => {
      state.twitch.view = "browse";
      state.twitch.q = e.target.value.trim();
      $("twitchFavBtn").classList.remove("active");
      $("twitchHistBtn").classList.remove("active");
      $("twitchFollowBtn").classList.remove("active");
      loadTwitchFeed();
    }, 320);
  });
  $("twitchFollowBtn").addEventListener("click", () => {
    state.twitch.view = state.twitch.view === "following" ? "browse" : "following";
    $("twitchFollowBtn").classList.toggle("active", state.twitch.view === "following");
    $("twitchFavBtn").classList.remove("active");
    $("twitchHistBtn").classList.remove("active");
    loadTwitchFeed();
  });
  $("twitchFavBtn").addEventListener("click", () => {
    state.twitch.view = state.twitch.view === "favorites" ? "browse" : "favorites";
    $("twitchFavBtn").classList.toggle("active", state.twitch.view === "favorites");
    $("twitchHistBtn").classList.remove("active");
    $("twitchFollowBtn").classList.remove("active");
    loadTwitchFeed();
  });
  $("twitchHistBtn").addEventListener("click", () => {
    state.twitch.view = state.twitch.view === "history" ? "browse" : "history";
    $("twitchHistBtn").classList.toggle("active", state.twitch.view === "history");
    $("twitchFavBtn").classList.remove("active");
    $("twitchFollowBtn").classList.remove("active");
    loadTwitchFeed();
  });
  document.querySelectorAll("#twitchCategoryBar .cat-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#twitchCategoryBar .cat-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.twitch.category = pill.dataset.twCat || "";
      state.twitch.view = "browse";
      state.twitch.q = "";
      $("twitchSearchInput").value = "";
      $("twitchFavBtn").classList.remove("active");
      $("twitchHistBtn").classList.remove("active");
      $("twitchFollowBtn").classList.remove("active");
      loadTwitchFeed();
    });
  });

  // --- YouTube events ---
  let ytTimer = null;
  $("youtubeSearchInput").addEventListener("input", (e) => {
    clearTimeout(ytTimer);
    ytTimer = setTimeout(() => {
      state.youtube.view = "browse";
      state.youtube.q = e.target.value.trim();
      $("youtubeFavBtn").classList.remove("active");
      $("youtubeHistBtn").classList.remove("active");
      loadYouTubeFeed();
    }, 350);
  });
  $("youtubeFavBtn").addEventListener("click", () => {
    state.youtube.view = state.youtube.view === "favorites" ? "browse" : "favorites";
    $("youtubeFavBtn").classList.toggle("active", state.youtube.view === "favorites");
    $("youtubeHistBtn").classList.remove("active");
    loadYouTubeFeed();
  });
  $("youtubeHistBtn").addEventListener("click", () => {
    state.youtube.view = state.youtube.view === "history" ? "browse" : "history";
    $("youtubeHistBtn").classList.toggle("active", state.youtube.view === "history");
    $("youtubeFavBtn").classList.remove("active");
    loadYouTubeFeed();
  });

  // --- Musique events (Spotify / Deezer / YT Music) ---
  const musicPlaceholders = {
    spotify: "Titre, artiste ou lien open.spotify.com…",
    deezer: "Titre, artiste ou lien deezer.com…",
    ytmusic: "Titre, artiste ou lien YouTube Music…",
    soundcloud: "Titre, remix, DJ mix ou lien soundcloud.com…",
  };
  document.querySelectorAll("[data-music-provider]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-music-provider]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.music.provider = btn.dataset.musicProvider;
      state.music.view = "browse";
      $("musicHistBtn").classList.remove("active");
      $("musicSearchInput").placeholder = musicPlaceholders[state.music.provider] || "Rechercher…";
      loadMusicFeed();
    });
  });

  let musTimer = null;
  $("musicSearchInput").addEventListener("input", (e) => {
    clearTimeout(musTimer);
    musTimer = setTimeout(() => {
      state.music.view = "browse";
      state.music.q = e.target.value.trim();
      $("musicHistBtn").classList.remove("active");
      loadMusicFeed();
    }, 350);
  });
  $("musicHistBtn").addEventListener("click", () => {
    state.music.view = state.music.view === "history" ? "browse" : "history";
    $("musicHistBtn").classList.toggle("active", state.music.view === "history");
    loadMusicFeed();
  });

  // Toggle rapide Audio vocal seul / Écran TV + Paroles dans l'onglet Musique (et sauvegarde immédiate du switch Paramètres)
  let musicAudioSwitchInFlight = false;
  async function applyMusicAudioOnlySetting(nextVal) {
    if (musicAudioSwitchInFlight) return;
    musicAudioSwitchInFlight = true;
    const quickBtn = $("musicAudioOnlyQuickBtn");
    const chk = $("setMusicAudioOnly");
    if (quickBtn) quickBtn.disabled = true;
    if (chk) chk.disabled = true;
    try {
      const data = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ musicAudioOnly: Boolean(nextVal) }),
      });
      if (typeof data.settings?.musicAudioOnly !== "boolean") {
        showToast("Redémarre le bot (Ctrl+C puis npm start) pour activer le mode Audio vocal !", "error");
        return;
      }
      state.settings = data.settings;
      state.status = data.status;
      renderSettingsForm();
      renderNowPlaying();
      showToast(
        data.settings.musicAudioOnly
          ? "🎧 Musique en Audio vocal uniquement (sans stream)"
          : "📺 Musique avec Écran TV + Paroles synchronisées",
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
      renderSettingsForm();
    } finally {
      musicAudioSwitchInFlight = false;
      if (quickBtn) quickBtn.disabled = false;
      if (chk) chk.disabled = false;
    }
  }

  $("musicAudioOnlyQuickBtn").addEventListener("click", () => {
    const nextVal = !Boolean(state.settings?.musicAudioOnly);
    applyMusicAudioOnlySetting(nextVal);
  });

  $("setMusicAudioOnly").addEventListener("change", (e) => {
    applyMusicAudioOnlySetting(e.target.checked);
  });

  // --- Personnalisation du Profil Discord (Token) ---
  $("reloadDiscordProfileBtn").addEventListener("click", () => {
    loadDiscordProfile().then(() => showToast("Profil Discord actualisé", "success"));
  });

  $("dpGuildSelect").addEventListener("change", (e) => {
    const g = (discordProfileCache?.guilds || []).find((x) => x.id === e.target.value);
    $("dpGuildNick").value = g?.nickname || "";
  });

  const bindImagePicker = (inputId, urlInputId, onReady) => {
    $(inputId).addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) {
        showToast("Image trop lourde (max 5 Mo).", "error");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const uri = String(reader.result || "");
        $(urlInputId).value = `[Image sélectionnée : ${file.name}]`;
        onReady(uri);
      };
      reader.readAsDataURL(file);
    });
  };

  bindImagePicker("dpAvatarFile", "dpAvatarUrl", (uri) => {
    pendingAvatarDataUri = uri;
    $("dpAvatarPreview").src = uri;
    $("dpAvatarPreview").classList.remove("hidden");
    $("dpAvatarFallback").classList.add("hidden");
  });

  bindImagePicker("dpBannerFile", "dpBannerUrl", (uri) => {
    pendingBannerDataUri = uri;
    $("dpBannerPreview").style.backgroundImage = `url("${uri}")`;
  });

  $("dpRemoveAvatarBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/discord-profile", {
        method: "POST",
        body: JSON.stringify({ removeAvatar: true }),
      });
      state.bot = data.bot;
      renderBotHeader();
      await loadDiscordProfile();
      showToast("Avatar Discord retiré.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("discordProfileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("dpSaveBtn");
    btn.disabled = true;
    btn.textContent = "Application…";
    try {
      const avatarText = $("dpAvatarUrl").value.trim();
      const bannerText = $("dpBannerUrl").value.trim();
      const payload = {
        globalName: $("dpGlobalName").value.trim(),
        pronouns: $("dpPronouns").value.trim(),
        bio: $("dpBio").value.trim(),
        status: $("dpStatus").value,
        idleActivityType: $("dpActivityType").value,
        idleActivityText: $("dpActivityText").value.trim(),
      };
      if (pendingAvatarDataUri) payload.avatar = pendingAvatarDataUri;
      else if (avatarText && /^https?:\/\//i.test(avatarText)) payload.avatar = avatarText;

      if (pendingBannerDataUri) payload.banner = pendingBannerDataUri;
      else if (bannerText && /^https?:\/\//i.test(bannerText)) payload.banner = bannerText;

      const guildId = $("dpGuildSelect").value;
      if (guildId) {
        payload.guildId = guildId;
        payload.nickname = $("dpGuildNick").value.trim();
      }

      const data = await api("/api/discord-profile", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      state.bot = data.bot;
      renderBotHeader();
      await loadDiscordProfile();
      showToast(
        data.updatedFields?.length
          ? `Profil Discord mis à jour : ${data.updatedFields.join(", ")}`
          : "Profil Discord à jour !",
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Enregistrer le profil Discord";
    }
  });

  // --- Music Collection Modal ---
  $("closeMusicColModal").addEventListener("click", () => $("musicCollectionModal").classList.add("hidden"));
  $("musicCollectionModal").addEventListener("click", (e) => {
    if (e.target === $("musicCollectionModal")) $("musicCollectionModal").classList.add("hidden");
  });
  $("musicColPlayAllBtn").addEventListener("click", async () => {
    const tracks = state.music.modalTracks || [];
    if (!tracks.length) return;
    $("musicCollectionModal").classList.add("hidden");
    await handlePlayPlatformMedia({ platform: "music", track: tracks[0], label: `${tracks[0].artist} — ${tracks[0].title}` });
    for (const t of tracks.slice(1, 50)) {
      await handleEnqueue({
        type: "music",
        id: t.id,
        name: `${t.artist} — ${t.title}`,
        group: (t.provider || "music").toUpperCase(),
        logo: t.cover || "",
        track: t,
      });
    }
  });
  $("musicColQueueAllBtn").addEventListener("click", async () => {
    const tracks = state.music.modalTracks || [];
    if (!tracks.length) return;
    $("musicCollectionModal").classList.add("hidden");
    for (const t of tracks.slice(0, 50)) {
      await api("/api/queue/add", {
        method: "POST",
        body: JSON.stringify({
          type: "music",
          id: t.id,
          name: `${t.artist} — ${t.title}`,
          group: (t.provider || "music").toUpperCase(),
          logo: t.cover || "",
          track: t,
        }),
      }).catch(() => {});
    }
    showToast(`${Math.min(tracks.length, 50)} titres ajoutés à la file !`, "success");
  });

  // --- Radios FM events ---
  let radioTimer = null;
  $("radioSearchInput").addEventListener("input", (e) => {
    clearTimeout(radioTimer);
    radioTimer = setTimeout(() => {
      state.radio.q = e.target.value.trim();
      loadRadioFeed();
    }, 320);
  });
  document.querySelectorAll("#radioCategoryBar .cat-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#radioCategoryBar .cat-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.radio.category = pill.dataset.radioCat || "";
      state.radio.q = "";
      $("radioSearchInput").value = "";
      loadRadioFeed();
    });
  });

  // --- ARTE.tv events ---
  let arteTimer = null;
  $("arteSearchInput").addEventListener("input", (e) => {
    clearTimeout(arteTimer);
    arteTimer = setTimeout(() => {
      state.arte.q = e.target.value.trim();
      loadArteFeed();
    }, 350);
  });
  document.querySelectorAll("#arteCategoryBar .cat-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#arteCategoryBar .cat-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.arte.category = pill.dataset.arteCat || "home";
      state.arte.q = "";
      $("arteSearchInput").value = "";
      loadArteFeed();
    });
  });

  // --- Cloud Debrid events ---
  $("debridOpenSettingsBtn").addEventListener("click", () => {
    switchTab("parametres");
    $("setDebridProvider")?.focus();
  });
  $("debridRefreshBtn").addEventListener("click", () => {
    loadDebridCloud();
  });
  let dbSearchTimer = null;
  $("debridSearchInput").addEventListener("input", (e) => {
    clearTimeout(dbSearchTimer);
    dbSearchTimer = setTimeout(() => {
      state.debrid.q = e.target.value.trim();
      loadDebridCloud();
    }, 280);
  });
  $("debridMagnetForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const magnet = $("debridMagnetInput").value.trim();
    if (!magnet) return;
    const btn = $("debridMagnetSubmitBtn");
    btn.disabled = true;
    btn.textContent = "Ajout…";
    try {
      const data = await api("/api/debrid/magnet", {
        method: "POST",
        body: JSON.stringify({ magnet }),
      });
      $("debridMagnetInput").value = "";
      showToast(
        data.item?.ready
          ? `⚡ En cache ! Prêt à lire : ${data.item.name}`
          : `Ajouté au cloud Debrid (${data.item?.status || "en cours"})`,
        "success"
      );
      await loadDebridCloud();
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "⚡ Ajouter au Cloud";
    }
  });

  // --- 🎌 Animes events (IPTV + YouTube Officiel + France.tv) ---
  document.querySelectorAll("[data-anime-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-anime-source]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.anime.source = btn.dataset.animeSource || "iptv";
      const isIptvSrc = state.anime.source === "iptv";
      $("animeIptvControls").classList.toggle("hidden", !isIptvSrc);
      $("animeOfficialControls").classList.toggle("hidden", isIptvSrc);
      if (isIptvSrc) {
        loadAnimeIptvFeed({ reset: true });
      } else {
        $("animeOfficialSearchInput").placeholder =
          state.anime.source === "francetv"
            ? "Chercher sur France.tv ou coller un lien france.tv/…"
            : "Chercher un épisode officiel gratuit ou coller un lien YouTube…";
        loadAnimeOfficialFeed();
      }
    });
  });

  let animeIptvTimer = null;
  $("animeIptvSearchInput").addEventListener("input", (e) => {
    clearTimeout(animeIptvTimer);
    animeIptvTimer = setTimeout(() => {
      state.anime.q = e.target.value.trim();
      loadAnimeIptvFeed({ reset: true });
    }, 240);
  });

  $("animeIptvCategorySelect").addEventListener("change", (e) => {
    state.anime.category = e.target.value;
    loadAnimeIptvFeed({ reset: true });
  });

  $("animeFavToggleBtn").addEventListener("click", () => {
    state.anime.favoritesOnly = !state.anime.favoritesOnly;
    $("animeFavToggleBtn").classList.toggle("active", state.anime.favoritesOnly);
    loadAnimeIptvFeed({ reset: true });
  });

  document.querySelectorAll("[data-anime-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-anime-kind]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.anime.kind = btn.dataset.animeKind || "all";
      loadAnimeIptvFeed({ reset: true });
    });
  });

  document.querySelectorAll("[data-anime-lang]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-anime-lang]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.anime.lang = btn.dataset.animeLang || "all";
      loadAnimeIptvFeed({ reset: true });
    });
  });

  $("animeIncludeAnimBtn").addEventListener("click", () => {
    state.anime.includeAnimation = !state.anime.includeAnimation;
    $("animeIncludeAnimBtn").classList.toggle("active", state.anime.includeAnimation);
    state.anime.category = "";
    loadAnimeIptvFeed({ reset: true });
  });

  $("animeLoadMoreBtn").addEventListener("click", () => {
    state.anime.offset += state.anime.limit;
    loadAnimeIptvFeed({ reset: false });
  });

  let animeOffTimer = null;
  $("animeOfficialSearchInput").addEventListener("input", (e) => {
    clearTimeout(animeOffTimer);
    animeOffTimer = setTimeout(() => {
      state.anime.officialQ = e.target.value.trim();
      loadAnimeOfficialFeed();
    }, 350);
  });

  document.querySelectorAll("[data-anime-yt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-anime-yt]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.anime.ytChannel = btn.dataset.animeYt || "adn";
      state.anime.officialQ = "";
      $("animeOfficialSearchInput").value = "";
      loadAnimeOfficialFeed();
    });
  });

  // --- 📡 Kick.com events ---
  let kickTimer = null;
  $("kickSearchInput").addEventListener("input", (e) => {
    clearTimeout(kickTimer);
    kickTimer = setTimeout(() => {
      state.kick.view = "browse";
      state.kick.q = e.target.value.trim();
      $("kickFavBtn").classList.remove("active");
      $("kickHistBtn").classList.remove("active");
      loadKickFeed();
    }, 320);
  });
  $("kickFavBtn").addEventListener("click", () => {
    state.kick.view = state.kick.view === "favorites" ? "browse" : "favorites";
    $("kickFavBtn").classList.toggle("active", state.kick.view === "favorites");
    $("kickHistBtn").classList.remove("active");
    loadKickFeed();
  });
  $("kickHistBtn").addEventListener("click", () => {
    state.kick.view = state.kick.view === "history" ? "browse" : "history";
    $("kickHistBtn").classList.toggle("active", state.kick.view === "history");
    $("kickFavBtn").classList.remove("active");
    loadKickFeed();
  });
  document.querySelectorAll("[data-kick-lang]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-kick-lang]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.kick.lang = btn.dataset.kickLang ?? "";
      state.kick.view = "browse";
      $("kickFavBtn").classList.remove("active");
      $("kickHistBtn").classList.remove("active");
      loadKickFeed();
    });
  });
  document.querySelectorAll("#kickCategoryBar .cat-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#kickCategoryBar .cat-pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.kick.category = pill.dataset.kickCat || "";
      state.kick.view = "browse";
      state.kick.q = "";
      $("kickSearchInput").value = "";
      $("kickFavBtn").classList.remove("active");
      $("kickHistBtn").classList.remove("active");
      loadKickFeed();
    });
  });

  // --- 📱 Clips Rapides events ---
  const updateClipsBadge = () => {
    const raw = $("clipsUrlsInput").value;
    const urls = raw
      .split(/[\r\n\s]+/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));
    const badge = $("clipsDetectedBadge");
    if (!badge) return;
    badge.classList.toggle("has-links", urls.length > 0);
    badge.textContent = urls.length === 0 ? "0 lien" : urls.length === 1 ? "1 lien prêt" : `${urls.length} liens prêts`;
  };
  $("clipsUrlsInput").addEventListener("input", updateClipsBadge);
  $("clipsUrlsInput").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      submitClipsBatch("play");
    }
  });
  $("clipsPasteBtn").addEventListener("click", async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        showToast("Presse-papiers vide.", "error");
        return;
      }
      const cur = $("clipsUrlsInput").value.trim();
      $("clipsUrlsInput").value = cur ? `${cur}\n${text}` : text;
      updateClipsBadge();
      $("clipsUrlsInput").focus();
    } catch {
      showToast("Autorise l'accès au presse-papiers ou utilise Ctrl+V.", "error");
    }
  });
  $("clipsClearInputBtn").addEventListener("click", () => {
    $("clipsUrlsInput").value = "";
    updateClipsBadge();
    $("clipsUrlsInput").focus();
  });
  $("clipsBatchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitClipsBatch("play").then(updateClipsBadge);
  });
  $("clipsQueueAllBtn").addEventListener("click", () => {
    submitClipsBatch("queue").then(updateClipsBadge);
  });
  $("clearClipsHistBtn").addEventListener("click", async () => {
    await api("/api/media/history/clear", { method: "POST", body: JSON.stringify({ platform: "clips" }) }).catch(() => {});
    renderClipsHistoryGrid([]);
    showToast("Historique des clips effacé.", "success");
  });

  // --- 📁 Vidéothèque Locale events ---
  $("localRescanBtn").addEventListener("click", () => {
    loadLocalLibrary({ force: true }).then(() => showToast("Dossiers rescannés !", "success"));
  });
  $("localAddFolderForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const p = $("localFolderInput").value.trim();
    if (!p) return;
    try {
      const data = await api("/api/local/folders", {
        method: "POST",
        body: JSON.stringify({ path: p }),
      });
      $("localFolderInput").value = "";
      renderLocalLibrary(data);
      showToast(`Dossier ajouté (${data.total || 0} vidéos détectées)`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
  let localSearchTimer = null;
  $("localSearchInput").addEventListener("input", (e) => {
    clearTimeout(localSearchTimer);
    localSearchTimer = setTimeout(() => {
      state.local.q = e.target.value.trim();
      loadLocalLibrary({ force: false });
    }, 220);
  });
  $("localGroupSelect").addEventListener("change", (e) => {
    state.local.folder = e.target.value;
    loadLocalLibrary({ force: false });
  });

  // --- Comptes Médias (Paramètres) ---
  $("importYoutubeCookiesFile").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $("setYoutubeCookies").value = String(reader.result || "");
      showToast(`Fichier ${file.name} chargé (cliquez sur Enregistrer)`, "success");
    };
    reader.readAsText(file);
  });

  $("mediaAccountsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const patch = {};
    const tw = $("setTwitchToken").value.trim();
    const yt = $("setYoutubeCookies").value.trim();
    const dz = $("setDeezerArl").value.trim();
    const dbProv = $("setDebridProvider").value.trim();
    const dbKey = $("setDebridApiKey").value.trim();
    if (tw) patch.twitchToken = tw;
    if (yt) patch.youtubeCookies = yt;
    if (dz) patch.deezerArl = dz;
    patch.debridProvider = dbProv;
    if (dbKey) patch.debridApiKey = dbKey;
    try {
      const data = await api("/api/media/accounts", {
        method: "POST",
        body: JSON.stringify(patch),
      });
      state.mediaAccounts = data.mediaAccounts;
      $("setTwitchToken").value = "";
      $("setYoutubeCookies").value = "";
      $("setDeezerArl").value = "";
      $("setDebridApiKey").value = "";
      renderMediaAccountBadges();
      showToast("Comptes médias & débrideur enregistrés !", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("clearMediaAccountsBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/media/accounts", {
        method: "POST",
        body: JSON.stringify({
          twitchToken: "",
          youtubeCookies: "",
          deezerArl: "",
          debridProvider: "",
          debridApiKey: "",
        }),
      });
      state.mediaAccounts = data.mediaAccounts;
      renderMediaAccountBadges();
      showToast("Tous les comptes médias ont été déliés.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Favorites toggle
  $("favoritesToggleBtn").addEventListener("click", () => {
    state.catalog.favoritesOnly = !state.catalog.favoritesOnly;
    $("favoritesToggleBtn").classList.toggle("active", state.catalog.favoritesOnly);
    fetchCatalog({ reset: true });
  });

  // Search debounce
  let searchTimer = null;
  $("catalogSearch").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.catalog.q = e.target.value.trim();
      fetchCatalog({ reset: true });
    }, 220);
  });

  // Category select
  $("catalogCategory").addEventListener("change", (e) => {
    state.catalog.category = e.target.value;
    fetchCatalog({ reset: true });
  });

  // Load more pagination
  $("loadMoreBtn").addEventListener("click", () => {
    state.catalog.offset += state.catalog.limit;
    fetchCatalog({ reset: false });
  });

  // Reload catalog
  $("reloadCatalogBtn").addEventListener("click", async () => {
    showToast("Rechargement du catalogue IPTV…");
    try {
      await api("/api/catalog/refresh", { method: "POST" });
      await fetchCatalog({ reset: true });
      showToast("Catalogue mis à jour", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Voice selection
  $("myVoiceCard").addEventListener("click", () => {
    state.selectedVoiceMode = "owner";
    state.selectedVoiceTarget = null;
    renderVoicePanel();
  });

  $("voiceChannelSelect").addEventListener("change", (e) => {
    const val = e.target.value;
    if (!val) {
      state.selectedVoiceMode = "owner";
      state.selectedVoiceTarget = null;
    } else {
      const [guildId, channelId] = val.split(":");
      state.selectedVoiceMode = "custom";
      state.selectedVoiceTarget = { guildId, channelId };
    }
    renderVoicePanel();
  });

  $("refreshVoiceBtn").addEventListener("click", async () => {
    try {
      state.voice = await api("/api/voice");
      renderVoicePanel();
      showToast("Salons vocaux actualisés", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Subscription refresh
  $("refreshSubBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/subscription/refresh", { method: "POST" });
      state.subscription = data.subscription;
      renderSubscription();
      showToast("Abonnement vérifié", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Stream controls
  $("pauseResumeBtn").addEventListener("click", async () => {
    const isPaused = state.status?.status === "paused";
    try {
      const data = await api(isPaused ? "/api/resume" : "/api/pause", { method: "POST" });
      state.status = data.status;
      renderNowPlaying();
      showToast(isPaused ? "Lecture reprise !" : "Lecture mise en pause", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("nextMediaBtn").addEventListener("click", async () => {
    try {
      const payload =
        state.selectedVoiceMode === "custom" && state.selectedVoiceTarget
          ? state.selectedVoiceTarget
          : {};
      const data = await api("/api/next", { method: "POST", body: JSON.stringify(payload) });
      state.status = data.status;
      if (data.queue) state.queue = data.queue;
      renderQueue();
      renderNowPlaying();
      showToast(`Lecture : ${data.status?.channel?.name || "Suivant"}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("prevEpBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/prev", { method: "POST" });
      state.status = data.status;
      renderNowPlaying();
      showToast(`Épisode précédent : ${data.status?.channel?.name || ""}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("nextEpBtn").addEventListener("click", () => $("nextMediaBtn").click());

  // Continue watching clear
  $("clearHistoryBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/history/clear", { method: "POST" });
      state.history = data.history || [];
      renderContinueWatching();
      showToast("Historique effacé", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Queue controls (Shuffle, Loop, Save Playlist, Next, Clear)
  $("queueShuffleBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/queue/shuffle", { method: "POST" });
      state.queue = data.queue || [];
      renderQueue();
      showToast("File d'attente mélangée 🔀", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("queueLoopBtn").addEventListener("click", async () => {
    const cur = state.status?.loopMode || "off";
    const nextMode = cur === "off" ? "all" : cur === "all" ? "one" : "off";
    try {
      const data = await api("/api/queue/loop", {
        method: "POST",
        body: JSON.stringify({ mode: nextMode }),
      });
      state.status = data.status;
      renderNowPlaying();
      const labels = { off: "Boucle désactivée", all: "Boucle : toute la file 🔁", one: "Boucle : titre en cours 🔂" };
      showToast(labels[nextMode], "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("queueSavePlaylistBtn").addEventListener("click", async () => {
    const name = window.prompt("Nom de la playlist perso (ex: Soirée Chill) :");
    if (!name || !name.trim()) return;
    try {
      const data = await api("/api/playlists", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), includeCurrent: true }),
      });
      state.savedPlaylists = data.playlists || [];
      renderSavedPlaylists();
      showToast(`Playlist « ${name.trim()} » sauvegardée !`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("queuePlayNextBtn").addEventListener("click", () => $("nextMediaBtn").click());
  $("queueClearBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/queue/clear", { method: "POST" });
      state.queue = data.queue || [];
      renderQueue();
      renderNowPlaying();
      showToast("File d'attente vidée", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Sleep Timer pills
  document.querySelectorAll("#sleepTimerPills .timer-pill").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const data = await api("/api/sleep-timer", {
          method: "POST",
          body: JSON.stringify({
            mode: btn.dataset.timerMode,
            minutes: Number(btn.dataset.timerMin || 0),
          }),
        });
        state.automation = data.automation;
        renderAutomation();
        showToast(
          btn.dataset.timerMode === "off"
            ? "Minuteur désactivé"
            : btn.dataset.timerMode === "end_of_vod"
              ? "Arrêt programmé à la fin du VOD"
              : `Minuteur armé (${btn.dataset.timerMin} min)`,
          "success"
        );
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  // Custom URL / Local File modal
  $("openCustomUrlBtn").addEventListener("click", () => {
    $("customUrlModal").classList.remove("hidden");
    $("customUrlInput").focus();
  });
  $("closeCustomUrlModal").addEventListener("click", () => $("customUrlModal").classList.add("hidden"));
  $("customUrlModal").addEventListener("click", (e) => {
    if (e.target === $("customUrlModal")) $("customUrlModal").classList.add("hidden");
  });
  $("customUrlForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = $("customUrlInput").value.trim();
    const title = $("customUrlTitleInput").value.trim();
    if (!url) return;
    $("customUrlModal").classList.add("hidden");
    $("customUrlInput").value = "";
    $("customUrlTitleInput").value = "";
    await handlePlayCustomUrl({ url, title });
  });
  $("customUrlQueueBtn").addEventListener("click", async () => {
    const url = $("customUrlInput").value.trim();
    const title = $("customUrlTitleInput").value.trim() || url.split(/[\\/]/).pop()?.split("?")[0] || "URL directe";
    if (!url) return showToast("Saisissez une URL ou un chemin de fichier.", "error");
    $("customUrlModal").classList.add("hidden");
    $("customUrlInput").value = "";
    $("customUrlTitleInput").value = "";
    await handleEnqueue({
      type: "custom",
      id: `url-${Date.now()}`,
      name: title,
      group: "URL directe",
      url,
    });
  });

  // Scheduler modal
  $("openScheduleModalBtn").addEventListener("click", () => {
    const d = new Date(Date.now() + 10 * 60_000);
    const localIso = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    $("schDateTime").value = localIso;
    if (!$("schChannelName").value && state.status?.channel?.name) {
      $("schChannelName").value = state.status.channel.name;
    }
    $("scheduleModal").classList.remove("hidden");
  });
  $("closeScheduleModal").addEventListener("click", () => $("scheduleModal").classList.add("hidden"));
  $("scheduleModal").addEventListener("click", (e) => {
    if (e.target === $("scheduleModal")) $("scheduleModal").classList.add("hidden");
  });
  $("schUseCurrentBtn").addEventListener("click", () => {
    if (state.status?.channel?.name) {
      $("schChannelName").value = state.status.channel.name;
    } else {
      showToast("Aucune chaîne en cours de lecture", "error");
    }
  });
  $("scheduleForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const channelName = $("schChannelName").value.trim();
    const dtVal = $("schDateTime").value;
    const repeatDaily = $("schRepeatDaily").checked;
    if (!channelName || !dtVal) return;

    const payload = {
      channelType: "live",
      channelName,
      label: channelName,
      runAtIso: new Date(dtVal).toISOString(),
      repeatDaily,
    };
    if (state.selectedVoiceMode === "custom" && state.selectedVoiceTarget) {
      payload.guildId = state.selectedVoiceTarget.guildId;
      payload.voiceChannelId = state.selectedVoiceTarget.channelId;
    }

    try {
      const data = await api("/api/schedules", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (data.automation) state.automation = data.automation;
      $("scheduleModal").classList.add("hidden");
      $("schChannelName").value = "";
      $("schRepeatDaily").checked = false;
      renderAutomation();
      showToast(`Programmation enregistrée : ${channelName}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("stopStreamBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/stop", { method: "POST" });
      state.status = data.status;
      renderNowPlaying();
      showToast("Stream arrêté", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("leaveVoiceBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/leave", { method: "POST" });
      state.status = data.status;
      renderNowPlaying();
      showToast("Déconnecté du salon vocal", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("restartBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/restart", { method: "POST" });
      state.status = data.status;
      renderNowPlaying();
      showToast("Flux / session redémarré", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // VOD Seek slider & skip buttons
  $("vodSeekSlider").addEventListener("input", (e) => {
    state.isSeekingVod = true;
    $("vodPosLabel").textContent = formatUptime(Number(e.target.value) * 1000);
  });

  $("vodSeekSlider").addEventListener("change", async (e) => {
    const targetSec = Number(e.target.value);
    state.isSeekingVod = false;
    try {
      const data = await api("/api/seek", {
        method: "POST",
        body: JSON.stringify({ seconds: targetSec }),
      });
      state.status = data.status;
      renderNowPlaying();
      showToast(`Position : ${formatUptime(targetSec * 1000)}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.querySelectorAll("[data-seek-delta]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const delta = btn.dataset.seekDelta;
      const curPos = state.status?.playback?.positionSec || 0;
      const targetSec = delta === "reset" ? 0 : Math.max(0, curPos + Number(delta));
      try {
        const data = await api("/api/seek", {
          method: "POST",
          body: JSON.stringify({ seconds: targetSec }),
        });
        state.status = data.status;
        renderNowPlaying();
        showToast(`Position : ${formatUptime(targetSec * 1000)}`, "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  });

  // VOD Audio / Subtitles live track switches
  $("vodAudioSelect").addEventListener("change", async (e) => {
    try {
      const data = await api("/api/tracks", {
        method: "POST",
        body: JSON.stringify({ audioIndex: Number(e.target.value) }),
      });
      state.status = data.status;
      renderNowPlaying();
      showToast("Piste audio changée !", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("vodSubSelect").addEventListener("change", async (e) => {
    try {
      const data = await api("/api/tracks", {
        method: "POST",
        body: JSON.stringify({ subtitleIndex: Number(e.target.value) }),
      });
      state.status = data.status;
      renderNowPlaying();
      showToast("Sous-titres mis à jour !", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // 1-click Mute button & Quick volume slider (debounced)
  $("quickMuteBtn").addEventListener("click", async () => {
    const cur = state.status?.volume ?? 100;
    let next;
    if (cur > 0) {
      state.mutedPrevVolume = cur;
      next = 0;
    } else {
      next = state.mutedPrevVolume || 100;
    }
    try {
      const data = await api("/api/volume", {
        method: "POST",
        body: JSON.stringify({ volume: next }),
      });
      state.status = data.status;
      renderNowPlaying();
      showToast(next === 0 ? "🔇 Son coupé (0%)" : `🔊 Son rétabli (${next}%)`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // GPU Auto-Detect button (Paramètres)
  $("detectGpuBtn").addEventListener("click", async () => {
    const btn = $("detectGpuBtn");
    btn.disabled = true;
    btn.textContent = "Analyse…";
    try {
      const res = await api("/api/gpu/detect?force=1");
      const rec = res.recommended || "software";
      $("setEncoder").value = rec;
      const foundList = (res.available || []).map((a) => a.label).join(", ");
      const saveRes = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ videoEncoder: rec }),
      });
      state.settings = saveRes.settings;
      state.status = saveRes.status;
      renderSettingsForm();
      renderNowPlaying();
      showToast(`GPU détecté et activé : ${rec.toUpperCase()} (${foundList})`, "success");
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "⚡ Détecter GPU";
    }
  });

  let volTimer = null;
  $("quickVolumeSlider").addEventListener("input", (e) => {
    $("quickVolumeVal").textContent = `${e.target.value}%`;
    clearTimeout(volTimer);
    volTimer = setTimeout(async () => {
      try {
        const data = await api("/api/volume", {
          method: "POST",
          body: JSON.stringify({ volume: Number(e.target.value) }),
        });
        state.status = data.status;
        renderNowPlaying();
        showToast(`Volume : ${data.volume}%`, "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    }, 350);
  });

  // Logo Mask zone multi-select pills & screen text char counter
  document.querySelectorAll("#logoZonesPicker .zone-pill").forEach((btn) => {
    btn.addEventListener("click", () => btn.classList.toggle("active"));
  });

  $("setScreenTextValue").addEventListener("input", (e) => {
    $("screenTextLen").textContent = String(e.target.value.length);
  });

  // EPG modal
  $("closeEpgModal").addEventListener("click", () => $("epgModal").classList.add("hidden"));
  $("epgModal").addEventListener("click", (e) => {
    if (e.target === $("epgModal")) $("epgModal").classList.add("hidden");
  });
  $("epgPlayChannelBtn").addEventListener("click", () => {
    const ch = state.epgModalChannel;
    $("epgModal").classList.add("hidden");
    if (ch) handlePlayMedia({ type: "live", id: ch.id, name: ch.name });
  });

  // Quick quality / codec selectors inside Now Playing
  $("quickQualitySelect").addEventListener("change", async (e) => {
    const [resolution, fps] = e.target.value.split("_");
    try {
      const data = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ resolution, fps: Number(fps) }),
      });
      state.settings = data.settings;
      state.status = data.status;
      renderSettingsForm();
      renderNowPlaying();
      showToast(`Qualité passée en ${resolution} @ ${fps} FPS`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("quickCodecSelect").addEventListener("change", async (e) => {
    try {
      const data = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ videoCodec: e.target.value }),
      });
      state.settings = data.settings;
      state.status = data.status;
      renderSettingsForm();
      renderNowPlaying();
      showToast(`Codec vidéo passé en ${e.target.value}`, "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Access form
  $("accessForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const data = await api("/api/access", {
        method: "POST",
        body: JSON.stringify({
          id: $("accessIdInput").value.trim(),
          label: $("accessLabelInput").value.trim(),
          role: $("accessRoleSelect").value,
        }),
      });
      state.accessList = data.accessList;
      $("accessIdInput").value = "";
      $("accessLabelInput").value = "";
      renderAccessList();
      showToast("Accès accordé", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Settings form
  $("settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const selectedZones = [...document.querySelectorAll("#logoZonesPicker .zone-pill.active")].map(
      (b) => b.dataset.zone
    );
    try {
      const data = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({
          botName: $("setBotName").value.trim(),
          prefix: $("setPrefix").value.trim(),
          resolution: $("setResolution").value,
          fps: Number($("setFps").value),
          videoCodec: $("setCodec").value,
          videoEncoder: $("setEncoder").value,
          x264Preset: $("setPreset").value,
          bitrateVideo: Number($("setBitrateVideo").value),
          audioBitrate: Number($("setAudioBitrate").value),
          viewerBufferMs: Number($("setViewerBufferMs").value),
          vodAudioLang: $("setVodAudioLang").value,
          vodSubtitleLang: $("setVodSubLang").value,
          streamPreview: $("setStreamPreview").checked,
          stopLeavesVoice: $("setStopLeavesVoice").checked,
          autoStopEmptyMinutes: Number($("setAutoStopEmptyMinutes").value || 0),
          autoSportFps: $("setAutoSportFps").checked,
          autoGamingFps: $("setAutoGamingFps").checked,
          watchPartyEnabled: $("setWatchPartyEnabled").checked,
          autoNextEpisode: $("setAutoNextEpisode").checked,
          autoNextYoutube: $("setAutoNextYoutube").checked,
          autoMusicRadio: $("setAutoMusicRadio").checked,
          musicLyrics: $("setMusicLyrics").checked,
          musicAudioOnly: $("setMusicAudioOnly").checked,
          pauseIntermissionScreen: $("setPauseIntermission").checked,
          autoFreezeFallback: $("setAutoFreezeFallback").checked,
          uiTheme: $("setUiTheme").value,
          discordPresence: $("setDiscordPresence").checked,
          logoMask: {
            enabled: $("setLogoMaskEnabled").checked,
            zones: selectedZones,
            text: $("setLogoMaskText").value.trim(),
            boxColor: $("setLogoMaskBoxColor").value,
            textColor: $("setLogoMaskTextColor").value,
            widthPct: Number($("setLogoMaskWidth").value),
            heightPct: Number($("setLogoMaskHeight").value),
          },
          screenText: {
            enabled: $("setScreenTextEnabled").checked,
            text: $("setScreenTextValue").value.trim(),
            position: $("setScreenTextPos").value,
            sizePct: Number($("setScreenTextSize").value),
            textColor: $("setScreenTextColor").value,
            bgColor: $("setScreenTextBg").value,
            scrolling: $("setScreenTextScroll").checked,
          },
        }),
      });
      state.settings = data.settings;
      state.status = data.status;
      state.bot = data.bot;
      renderBotHeader();
      renderSettingsForm();
      renderNowPlaying();
      applyUiTheme(state.settings?.uiTheme || "default");
      showToast(
        data.restarted ? "Paramètres enregistrés et stream relancé !" : "Paramètres enregistrés !",
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("resetSettingsBtn").addEventListener("click", () => {
    $("setResolution").value = "1080p";
    $("setFps").value = "30";
    $("setCodec").value = "H264";
    $("setEncoder").value = "software";
    $("setPreset").value = "superfast";
    $("setBitrateVideo").value = "4500";
    $("setAudioBitrate").value = "192";
    $("setViewerBufferMs").value = "150";
    $("setVodAudioLang").value = "fr";
    $("setVodSubLang").value = "off";
    $("setStreamPreview").checked = false;
    $("setStopLeavesVoice").checked = false;
    $("setAutoStopEmptyMinutes").value = "5";
    $("setAutoSportFps").checked = false;
    $("setAutoNextEpisode").checked = true;
    $("setDiscordPresence").checked = true;
    $("setLogoMaskEnabled").checked = false;
    $("setScreenTextEnabled").checked = false;
    showToast("Valeurs recommandées chargées (cliquez sur Enregistrer)");
  });

  // --- Aperçu live, Enregistreur/Clip MP4, Stream Deck, Fiche Média & Thèmes ---
  $("togglePreviewBtn").addEventListener("click", () => toggleLivePreview());
  $("refreshPreviewBtn").addEventListener("click", () => refreshLivePreview({ force: true }));
  $("recToggleBtn").addEventListener("click", () => handleToggleRecording());
  $("recClipBtn").addEventListener("click", () => handleQuickClip(30));
  $("pinCurrentToDeckBtn").addEventListener("click", () => pinCurrentStreamToDeck());
  $("pinDeckHeaderBtn").addEventListener("click", () => pinCurrentStreamToDeck());

  $("closeDetailsModal").addEventListener("click", () => {
    $("mediaDetailsModal").classList.add("hidden");
  });
  $("mediaDetailsModal").addEventListener("click", (e) => {
    if (e.target.id === "mediaDetailsModal") {
      $("mediaDetailsModal").classList.add("hidden");
    }
  });

  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const theme = btn.dataset.themePick;
      applyUiTheme(theme);
      api("/api/settings", { method: "POST", body: JSON.stringify({ uiTheme: theme }) }).catch(() => {});
    });
  });
  $("setUiTheme").addEventListener("change", (e) => {
    const theme = e.target.value;
    applyUiTheme(theme);
    api("/api/settings", { method: "POST", body: JSON.stringify({ uiTheme: theme }) }).catch(() => {});
  });

  // Logs clear
  $("clearLogsBtn").addEventListener("click", async () => {
    await api("/api/logs/clear", { method: "POST" }).catch(() => {});
    state.logs = [];
    $("logsTerminal").innerHTML = "";
  });

  // Modal close
  $("closeSeriesModal").addEventListener("click", () => $("seriesModal").classList.add("hidden"));
  $("seriesModal").addEventListener("click", (e) => {
    if (e.target === $("seriesModal")) $("seriesModal").classList.add("hidden");
  });

  // --- Bloc 5 : Login / Logout / Sécurité ---
  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("loginError");
    errEl.classList.add("hidden");
    const submitBtn = $("loginSubmitBtn");
    submitBtn.disabled = true;
    try {
      await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: $("loginUsername").value.trim(),
          password: $("loginPassword").value,
        }),
      });
      hideLoginScreen();
      await bootstrapApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      submitBtn.disabled = false;
    }
  });

  $("logoutBtn").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    showLoginScreen();
  });

  $("authSettingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const enabled = $("setAuthEnabled").checked;
    const username = $("setAuthUsername").value.trim();
    const password = $("setAuthPassword").value;
    const confirm = $("setAuthPasswordConfirm").value;

    if (password && password !== confirm) {
      showToast("Les deux mots de passe ne correspondent pas.", "error");
      return;
    }

    try {
      const data = await api("/api/auth/settings", {
        method: "POST",
        body: JSON.stringify({ enabled, username, password }),
      });
      state.auth = data.auth;
      $("setAuthPassword").value = "";
      $("setAuthPasswordConfirm").value = "";
      renderAuthSettings();
      showToast(
        data.auth.enabled
          ? `Protection activée (${data.auth.username}) !`
          : "Protection désactivée.",
        "success"
      );
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  $("revokeSessionsBtn").addEventListener("click", async () => {
    try {
      await api("/api/auth/revoke", { method: "POST" });
      connectSse();
      showToast("Tous les autres appareils ont été déconnectés.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // --- Bloc 5 : Profils IPTV Multi-sources ---
  $("profMode").addEventListener("change", (e) => {
    const isM3u = e.target.value === "m3u";
    $("profM3uField").style.display = isM3u ? "" : "none";
    $("profHostField").style.display = isM3u ? "none" : "";
    $("profUserField").style.display = isM3u ? "none" : "";
    $("profPassField").style.display = isM3u ? "none" : "";
  });

  $("addProfileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const mode = $("profMode").value;
    try {
      const data = await api("/api/iptv-profiles", {
        method: "POST",
        body: JSON.stringify({
          name: $("profName").value.trim(),
          mode,
          xtreamHost: $("profHost").value.trim(),
          xtreamUsername: $("profUser").value.trim(),
          xtreamPassword: $("profPass").value.trim(),
          m3uUrl: $("profM3uUrl").value.trim(),
        }),
      });
      state.iptvProfiles = data.profiles || [];
      $("addProfileForm").reset();
      $("profMode").dispatchEvent(new Event("change"));
      renderIptvProfiles();
      showToast("Profil IPTV ajouté !", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // --- Télécommande Smartphone (Wi-Fi local + QR Code) ---
  $("setLanAccessEnabled").addEventListener("change", async (e) => {
    const enabled = Boolean(e.target.checked);
    try {
      const info = await api("/api/network/remote", {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      renderRemoteAccessCard(info);
      showToast(
        enabled
          ? `Télécommande Wi-Fi activée ! Scanne le QR Code sur ${info.primaryUrl}`
          : "Accès Wi-Fi désactivé (retour en local 127.0.0.1).",
        "success"
      );
      // Reconnecte le flux SSE proprement après le hot-rebind HTTP
      setTimeout(() => connectSse(), 450);
    } catch (err) {
      e.target.checked = !enabled;
      showToast(err.message, "error");
    }
  });

  $("copyRemoteUrlBtn").addEventListener("click", () => {
    const url = $("remotePrimaryUrl").value.trim();
    if (url) copyToClipboard(url, "URL Wi-Fi copiée !");
  });

  $("copyFirewallCmdBtn").addEventListener("click", () => {
    const cmd = $("remoteFirewallCmd").textContent.trim();
    if (cmd) copyToClipboard(cmd, "Commande PowerShell copiée !");
  });

  // --- Sauvegarde & Restauration (.json) ---
  $("exportBackupBtn").addEventListener("click", () => {
    window.location.href = "/api/backup/export";
    showToast("Téléchargement de la sauvegarde .json lancé !", "success");
  });

  $("importBackupFile").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const data = await api("/api/backup/import", {
        method: "POST",
        body: JSON.stringify(parsed),
      });
      const summary = (data.restored || []).join(", ") || "Aucune donnée modifiée";
      $("backupStatusText").textContent = `✅ Sauvegarde restaurée : ${summary}.`;
      showToast(`Sauvegarde importée (${data.restored?.length || 0} sections) !`, "success");
      await bootstrapApp();
    } catch (err) {
      $("backupStatusText").textContent = `❌ Erreur d'import : ${err.message}`;
      showToast(`Import échoué : ${err.message}`, "error");
    }
  });

  // --- Stats Wrapped ---
  $("refreshStatsBtn").addEventListener("click", () => loadStatsDashboard());
  $("resetStatsBtn").addEventListener("click", async () => {
    if (!window.confirm("Réinitialiser toutes tes statistiques d'écoute et de visionnage ?")) return;
    try {
      const data = await api("/api/stats/reset", { method: "POST" });
      renderStatsDashboard(data.stats || data);
      showToast("Statistiques remises à zéro.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // --- Barre Télécommande Smartphone (Sticky Mobile) ---
  $("mobPauseBtn").addEventListener("click", () => $("pauseResumeBtn")?.click());
  $("mobNextBtn").addEventListener("click", () => $("nextMediaBtn")?.click());
  $("mobStopBtn").addEventListener("click", () => $("stopStreamBtn")?.click());
  $("mobMuteBtn").addEventListener("click", () => $("quickMuteBtn")?.click());
  const adjustMobVolume = async (delta) => {
    if (!state.status?.channel) return;
    const cur = state.status.volume ?? 100;
    const next = Math.min(200, Math.max(0, cur + delta));
    try {
      const d = await api("/api/volume", { method: "POST", body: JSON.stringify({ volume: next }) });
      state.status = d.status;
      renderNowPlaying();
      showToast(`Volume : ${d.volume}%`);
    } catch (err) {
      showToast(err.message, "error");
    }
  };
  $("mobVolDownBtn").addEventListener("click", () => adjustMobVolume(-10));
  $("mobVolUpBtn").addEventListener("click", () => adjustMobVolume(10));

  // --- Bloc 5 : Raccourcis clavier globaux ---
  document.addEventListener("keydown", async (e) => {
    if (document.body.classList.contains("auth-locked")) return;
    const tag = (e.target?.tagName || "").toLowerCase();
    const isTyping = tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable;

    if (e.key === "Escape") {
      ["seriesModal", "epgModal", "customUrlModal", "scheduleModal", "musicCollectionModal"].forEach((id) =>
        $(id)?.classList.add("hidden")
      );
      return;
    }
    if (isTyping) return;

    if (e.key === "/") {
      e.preventDefault();
      switchTab("lecture");
      $("catalogSearch")?.focus();
      return;
    }

    if (e.code === "Space" && state.status?.playback?.isVod) {
      e.preventDefault();
      $("pauseResumeBtn")?.click();
      return;
    }

    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && state.status?.playback?.isVod) {
      e.preventDefault();
      const delta = e.key === "ArrowRight" ? 15 : -15;
      const targetSec = Math.max(0, (state.status.playback.positionSec || 0) + delta);
      api("/api/seek", { method: "POST", body: JSON.stringify({ seconds: targetSec }) })
        .then((d) => {
          state.status = d.status;
          renderNowPlaying();
          showToast(`Position : ${formatUptime(targetSec * 1000)}`);
        })
        .catch(() => {});
      return;
    }

    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      if (!state.status?.channel) return;
      e.preventDefault();
      const cur = state.status.volume ?? 100;
      const next = Math.min(200, Math.max(0, cur + (e.key === "ArrowUp" ? 10 : -10)));
      api("/api/volume", { method: "POST", body: JSON.stringify({ volume: next }) })
        .then((d) => {
          state.status = d.status;
          renderNowPlaying();
          showToast(`Volume : ${d.volume}%`);
        })
        .catch(() => {});
      return;
    }

    if (e.key === "m" || e.key === "M") {
      if (!state.status?.channel) return;
      e.preventDefault();
      const cur = state.status.volume ?? 100;
      let next;
      if (cur > 0) {
        state.mutedPrevVolume = cur;
        next = 0;
      } else {
        next = state.mutedPrevVolume || 100;
      }
      api("/api/volume", { method: "POST", body: JSON.stringify({ volume: next }) })
        .then((d) => {
          state.status = d.status;
          renderNowPlaying();
          showToast(next === 0 ? "🔇 Son coupé (0%)" : `🔊 Son rétabli (${next}%)`);
        })
        .catch(() => {});
    }
  });
}

let localClockStarted = false;

async function bootstrapApp() {
  try {
    const data = await api("/api/bootstrap");
    state.bot = data.bot;
    state.status = data.status;
    state.voice = data.voice;
    state.subscription = data.subscription;
    state.counts = data.counts;
    state.favorites = new Set(data.favorites || []);
    state.history = data.history || [];
    state.queue = data.queue || [];
    state.automation = data.automation || state.automation;
    state.auth = data.auth || state.auth;
    state.iptvProfiles = data.iptvProfiles || [];
    state.savedPlaylists = data.savedPlaylists || [];
    state.quickDeck = data.quickDeck || [];
    state.recorder = data.recorder || { recording: false };
    state.mediaAccounts = data.mediaAccounts || state.mediaAccounts;
    state.mediaFavorites = data.mediaFavorites || state.mediaFavorites;
    state.accessList = data.accessList || [];
    state.settings = data.settings;
    state.events = data.events || [];
    state.logs = data.logs || [];

    renderBotHeader();
    renderNowPlaying();
    renderQuickDeck();
    renderRecorderState();
    renderContinueWatching();
    renderQueue();
    renderSavedPlaylists();
    renderAutomation();
    renderVoicePanel();
    renderSubscription();
    renderCatalogCounts();
    renderAccessList();
    renderSettingsForm();
    applyUiTheme(state.settings?.uiTheme || localStorage.getItem("iptv_ui_theme") || "default", {
      persistLocal: true,
    });
    renderAuthSettings();
    renderMediaAccountBadges();
    renderIptvProfiles();
    renderEvents();
    renderAllLogs();

    await fetchCatalog({ reset: true });
    connectSse();

    if (!localClockStarted) {
      localClockStarted = true;
      setInterval(() => {
        if (state.status && ["running", "reconnecting"].includes(state.status.status)) {
          state.status.uptimeMs = (state.status.uptimeMs || 0) + 1000;
          $("npUptimeBadge").textContent = formatUptime(state.status.uptimeMs);
          if (state.status.playback?.isVod && !state.isSeekingVod) {
            state.status.playback.positionSec = (state.status.playback.positionSec || 0) + 1;
            $("vodPosLabel").textContent = formatUptime(state.status.playback.positionSec * 1000);
            $("vodSeekSlider").value = String(state.status.playback.positionSec);
          }
        } else if (!state.status?.channel) {
          stopLivePreview();
        }
        if (state.recorder?.recording) {
          state.recorder.elapsedSec = (state.recorder.elapsedSec || 0) + 1;
          renderRecorderState();
        }
        if (state.automation?.sleepTimer?.active || state.automation?.emptyStop?.active) {
          renderAutomation();
        }
      }, 1000);
    }
  } catch (err) {
    showToast(`Erreur d'initialisation : ${err.message}`, "error");
  }
}

async function init() {
  initSavedUiTheme();
  bindEvents();

  try {
    const authMe = await api("/api/auth/me");
    if (authMe.enabled && !authMe.authenticated) {
      showLoginScreen();
      return;
    }
    hideLoginScreen();
    await bootstrapApp();
  } catch (err) {
    showToast(`Erreur de connexion au serveur : ${err.message}`, "error");
  }
}

init();

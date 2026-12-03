# AGENTS.md — Discord IPTV & Multi-Media Streamer

Guide de contexte complet pour reprendre le développement du projet **discord-iptv-streamer** dans T3 Code ou tout autre agent de code.

## 1. Vue d'ensemble du projet
Application **Node.js (ESM)** permettant de diffuser des flux vidéo/audio dans un salon vocal Discord (Go Live WebRTC H264/VP8 + DAVE E2EE, ou mode Audio seul sans partage d'écran pour la musique) avec un **panel web SPA zéro-dépendance** en temps réel (SSE).

- **Langue de l'utilisateur :** Français (UI, logs, réponses).
- **Démarrage :** `npm start` → panel web sur `http://127.0.0.1:3000` (ou `0.0.0.0:3000` si la télécommande Wi-Fi local est activée).
- **Tests :** `npm test` (suite `node:test` isolée dans `test/`, zéro dépendance) et `npm run test:pipeline` (diagnostic FFmpeg/NUT/WebRTC).
- **Environnement de développement :**
  - OS : Windows (compatibilité Linux/systemd conservée dans `deploy/discord-iptv.service`).
  - Hardware : NVIDIA RTX 4060 (NVENC disponible) + Intel i5-12450H.
  - FFmpeg : `6.0-essentials` (chemin configuré dans `.env`).
  - `yt-dlp` : téléchargé/géré automatiquement dans `data/bin/yt-dlp.exe`.

## 2. Architecture des fichiers clés

| Fichier / Dossier | Rôle |
| --- | --- |
| `src/index.js` | Point d'entrée : bootstrap Discord, IPTV, StreamManager, Automation, WebPanelServer. |
| `src/config/config.js` | Lecture et validation de `.env` (ne jamais exposer les secrets). |
| `src/services/streamManager.js` + `src/services/stream/` | Cœur FFmpeg + WebRTC Discord : `streamManager.js` (cycle de vie, queue, télémétrie, watchdog anti-freeze, audio-seul), `stream/smoothStreamRunner.js` (tampon 4 Mo, attente `conn.ready`, alignement IDR, pacing lissé sans rafales), `stream/intermissionCard.js` (carte Pause/Entracte 5 FPS + aperçu JPEG zéro-connexion depuis keyframe H.264), `stream/ffmpegUtils.js` (polices, `escapeDrawtext`, overlays, langues), `stream/musicTvCard.js` (pré-rendu PNG carte TV), `stream/ffmpegArgs.js` (`buildFfmpegArgs` Live/VOD/HLS/Musique). |
| `src/services/recorderService.js` | Enregistreur & Clip instantané `.mp4` (`-c:v copy`, zéro ré-encodage) dans `data/recordings/`. |
| `src/services/iptvService.js` | Client Xtream Codes / M3U, catalogues Live / VOD / Séries / Animes (`queryAnimeCatalog`), EPG, multi-profils IPTV. |
| `src/services/mediaProvidersService.js` + `src/services/media/` | Façade unifiée + modules par plateforme : `media/mediaUtils.js` (constantes, LRC/ASS), `media/twitchProvider.js`, `media/youtubeProvider.js`, `media/musicProvider.js` (Deezer, YT Music, Spotify, SoundCloud, Radios FM, LRCLIB), `media/videoCatalogProvider.js` (ARTE.tv, Animes gratuits YouTube/France.tv, Kick, Clips Rapides), `media/metadataProvider.js` (fiches AniList / iTunes FR / Wikipédia FR + bandes-annonces YouTube). |
| `src/services/debridService.js` | Client REST Cloud Debrid personnel (Real-Debrid, AllDebrid, TorBox — uniquement le cloud de l'utilisateur, aucun scraper tiers). |
| `src/services/localLibraryService.js` | Explorateur de dossiers vidéo locaux sur le PC (tri naturel des épisodes + `seriesContext` auto-next). |
| `src/services/stateStore.js` | Persistance JSON dans `data/panel-state.json` (supporte `{ stateFile }` / `{ dataDir }` pour tests isolés), favoris, historique, reprises VOD, playlists, programmations, accès Discord, paramètres, stats « Wrapped », export/import `.json` sans secrets. |
| `src/services/automationService.js` | Sleep timer, auto-stop salon vide, scheduler de diffusions planifiées, audience vocale. |
| `src/services/authService.js` | Authentification optionnelle du panel web (scrypt + cookies HMAC-SHA256 + rate-limit IP). |
| `src/utils/qrCodeSvg.js` | Générateur QR Code ISO/IEC 18004 pur JS (SVG hors-ligne, zéro dépendance) pour la télécommande Wi-Fi smartphone. |
| `src/web/webServer.js` + `src/web/routes/` | Serveur HTTP + SSE + `/manifest.webmanifest` + hot-rebind `127.0.0.1` ↔ `0.0.0.0` + 6 routeurs API par domaine (`authRoutes.js`, `iptvRoutes.js`, `mediaRoutes.js`, `localDebridRoutes.js`, `playbackRoutes.js`, `systemRoutes.js`). |
| `src/web/public/index.html` | Interface SPA du panel (onglets Lecture, Accès, Paramètres, Stats, Journal + barre télécommande mobile). |
| `src/web/public/styles.css` + `src/web/public/css/` | Manifeste CSS (`@import`) + 6 feuilles modulaires (`base`, `components`, `player-catalog`, `panels-modals`, `media-hubs`, `stats-remote-responsive`). |
| `src/web/public/app.js` + `src/web/public/js/` | Frontend SPA en ES modules natifs (`<script type="module">`) : `app.js` (SSE, events, bootstrap) + `js/core.js`, `js/playbackRender.js`, `js/iptvCatalog.js`, `js/mediaFeeds.js`, `js/statsAndRemote.js`. |
| `src/commands/commandHandler.js` | Commandes texte Discord (`!` par défaut). |
| `test/*.test.js` | Suite de tests automatisés `node:test` (FFmpeg args, StateStore sans fuite de secrets, AuthService, IptvService, LocalLibraryService, MediaProviders/Utils, WebPanelServer HTTP, intégrité statique JS/HTML/CSS/ESM). |

## 3. Règles techniques importantes (pièges déjà résolus)
1. **Ne jamais utiliser `<canvas>` pour les graphiques :** sur Windows avec scaling DPI, les `<canvas>` ont provoqué une croissance verticale infinie. Toujours utiliser des barres HTML/CSS pures (comme dans l'onglet **Stats**).
2. **Cache navigateur :** `_serveStatic` dans `webServer.js` envoie `Cache-Control: no-store`. Lors d'une modification de CSS ou JS frontend, incrémenter le paramètre `?v=...` dans `index.html`, `styles.css` et les imports relatifs dans `app.js` / `js/*.js`.
3. **FFmpeg `drawtext` & apostrophes :** dans `escapeDrawtext` (`src/services/stream/ffmpegUtils.js`), remplacer `'` par `\u2019` (une apostrophe échappée `\'` reste littérale dans un filtergraph entre quotes simples).
4. **Carte TV Musique :** ne pas appliquer de `gblur` 1080p en temps réel dans FFmpeg (trop lourd CPU). Utiliser `renderMusicTvCardImage()` (`src/services/stream/musicTvCard.js`, pré-rendu PNG une seule fois, ~288 ms) puis NVENC/x264 en live. Par défaut `musicAudioOnly: true` diffuse la musique en audio vocal seul sans Go Live.
5. **Manifests HLS (`.m3u8` — ARTE.tv, Kick, etc.) :** ne pas passer `-reconnect_at_eof 1` sur un manifest HLS, sinon FFmpeg boucle indéfiniment sur le manifest.
6. **Sécurité & Secrets :** ne jamais commiter `.env`, `data/`, ni inclure de secrets (`USER_TOKEN`, `XTREAM_PASSWORD`, `auth`, `mediaAccounts`, cookies, clés API) dans `exportBackup()` ou dans les logs.
7. **Ne jamais modifier `node_modules/`.**

## 4. Vérifications rapides avant de terminer une tâche
- Lancer `npm test` : exécute automatiquement tous les tests unitaires, l'intégration HTTP, `node --check` sur tout `src/**/*.js`, la cohérence de tous les `$("id")` entre le frontend et `index.html`, l'absence de `<canvas>` et la validité des imports ES modules / `@import` CSS.
- Ne jamais écraser le vrai `data/panel-state.json` de l'utilisateur pendant les tests (utiliser `new StateStore(cfg, { stateFile })` dans un dossier temporaire).

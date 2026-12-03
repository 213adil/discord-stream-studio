# Discord IPTV & Multi-Media Streamer

Application **Node.js (ESM, zéro bundler)** robuste, basse latence et multiplateforme (**Windows** & **Ubuntu Linux**) permettant de diffuser des flux vidéo et audio dans un salon vocal Discord (**Go Live WebRTC H.264/VP8 + DAVE E2EE**, ou mode **Audio seul** sans partage d'écran pour la musique), pilotée par un **panel web SPA temps réel (SSE)** et par des **commandes texte Discord**.

> ⚠️ **Avertissement légal & Conditions d'Utilisation :**
> - Ce projet est fourni à des fins **personnelles et éducatives uniquement**.
> - L'automatisation d'un compte utilisateur Discord (selfbot) est contraire aux Conditions d'Utilisation de Discord et expose le compte utilisé à un risque de suspension. Utilisez exclusivement un compte secondaire dédié, à vos propres risques.
> - Ce dépôt est un **lecteur / passerelle média générique** : il ne fournit **aucune playlist IPTV, aucun identifiant, ni aucun contenu protégé**. Utilisez uniquement des flux et contenus dont vous disposez légitimement des droits.

---

## Fonctionnalités principales

### Diffusion & Moteur FFmpeg / WebRTC
- **Go Live WebRTC** 720p / 1080p, 30 / 50 / 60 FPS (mode **Auto-FPS Sport / Gaming**), codecs **H.264** (`libx264`, **NVIDIA NVENC**, **Intel QSV**, **AMD AMF**, **VAAPI**) ou **VP8**.
- **Mode Musique Audio seul** (par défaut, ~0.5 % CPU sans partage d'écran) ou **Carte TV Musique** pré-rendue en PNG avec pochette floutée et paroles synchronisées **LRCLIB** (`.ass`).
- **Contrôle VOD avancé** : seek rapide, reprise automatique, pistes audio et sous-titres, volume dynamique (0–200 %), enchaînement automatique des épisodes (`seriesContext`), file d'attente (queue, shuffle, boucle) et playlists sauvegardées.
- **Overlays live** : masquage de logo / watermark multi-zones (`drawbox`) et texte à l'écran fixe ou défilant (`drawtext`).
- **Télémétrie temps réel** : FPS, bitrate, vitesse FFmpeg, diagnostics WebRTC et suivi de l'audience vocale.

### Sources médias intégrées
- **IPTV** : Xtream Codes (Live, VOD, Séries, Animes, EPG, infos abonnement) & playlists M3U/M3U8, multi-profils basculables à chaud.
- **Plateformes Live & Vidéo** : Twitch, Kick, YouTube (InnerTube + `yt-dlp` auto-géré), ARTE.tv (Player v2 HLS), Animes officiels gratuits (YouTube ADN / Crunchyroll FR / Ani-One & France.tv), Clips Rapides (TikTok, X, Reddit, Instagram Reels, Twitch Clips, Vimeo, Dailymotion).
- **Musique & Radio** : YouTube Music, Spotify, Deezer, SoundCloud et Radios FM / Webradios (sélection FR/Lofi + Radio Browser).
- **Bibliothèque personnelle** : **Vidéothèque locale** (explorateur de dossiers PC avec tri naturel des épisodes `E1, E2, ..., E10`) et **Cloud Debrid personnel** (Real-Debrid, AllDebrid, TorBox — uniquement votre propre cloud).

### Panel Web SPA, Sécurité & Automatisations
- **Interface temps réel** via Server-Sent Events (SSE), sans dépendance frontend ni étape de build.
- **Télécommande Smartphone Wi-Fi (PWA + QR Code SVG hors-ligne)** : bascule à chaud `127.0.0.1` ↔ `0.0.0.0`, barre de télécommande mobile sticky.
- **Authentification optionnelle** : hachage `scrypt`, cookie de session signé HMAC-SHA256 (`HttpOnly`), protection anti-bruteforce par IP.
- **Automatisations** : Sleep timer, auto-stop lorsque le salon vocal est vide, programmations planifiées (Scheduler), statut/présence Discord personnalisable.
- **Statistiques « Wrapped » & Sauvegarde** : tableau de bord d'écoute/visionnage (HTML/CSS pur) + export/import `.json` garanti sans aucun secret.

---

## Architecture du projet

```text
discord-iptv-streamer/
├── package.json
├── LICENSE
├── .env.example
├── README.md
├── AGENTS.md
├── deploy/
│   └── discord-iptv.service                # Service systemd Ubuntu
├── scripts/
│   └── test-pipeline.js                    # Test bout-en-bout FFmpeg -> NUT -> Demuxer
├── test/                                   # Suite de tests unitaires & d'intégrité (node:test)
│   ├── authService.test.js
│   ├── ffmpegArgs.test.js
│   ├── iptvService.test.js
│   ├── localLibraryService.test.js
│   ├── mediaAndUtils.test.js
│   ├── projectIntegrity.test.js
│   ├── smoothStreamRunner.test.js
│   ├── stateStore.test.js
│   ├── studioFeatures.test.js
│   └── webServer.test.js
└── src/
    ├── index.js                            # Point d'entrée & cycle de vie global
    ├── config/
    │   └── config.js                       # Lecture/validation .env & presets qualité
    ├── commands/
    │   └── commandHandler.js               # Commandes texte Discord (!iptv, !play, !music, ...)
    ├── services/
    │   ├── streamManager.js                # Orchestration WebRTC Go Live & FFmpeg
    │   ├── recorderService.js              # Enregistrement & clips instantanés .mp4 (-c:v copy)
    │   ├── stream/
    │   │   ├── smoothStreamRunner.js       # Horloge A/V unifiée, porte IDR, pacing Windows/WebRTC
    │   │   ├── intermissionCard.js         # Carte Pause/Entracte + aperçu live JPEG zéro-connexion
    │   │   ├── ffmpegUtils.js              # Polices, drawtext, overlays, langues
    │   │   ├── musicTvCard.js              # Pré-rendu PNG de la carte TV Musique
    │   │   └── ffmpegArgs.js               # Construction des arguments FFmpeg (NVENC ULL / x264 / HLS)
    │   ├── mediaProvidersService.js        # Façade unifiée des sources externes
    │   ├── media/
    │   │   ├── mediaUtils.js               # Constantes, LRC/ASS, helpers HTTP
    │   │   ├── twitchProvider.js           # Twitch GQL & résolution flux
    │   │   ├── youtubeProvider.js          # YouTube InnerTube & playlists
    │   │   ├── musicProvider.js            # Deezer, YT Music, Spotify, SoundCloud, Radios, LRCLIB
    │   │   ├── videoCatalogProvider.js     # ARTE.tv, Animes officiels, France.tv, Kick, Clips
    │   │   └── metadataProvider.js         # Fiches AniList / iTunes / Wikipédia & bandes-annonces
    │   ├── iptvService.js                  # Client Xtream Codes / M3U / EPG / recherche floue
    │   ├── debridService.js                # Client REST Cloud Debrid personnel
    │   ├── localLibraryService.js          # Explorateur vidéo local & tri naturel
    │   ├── stateStore.js                   # Persistance JSON (data/panel-state.json) & backup
    │   ├── automationService.js            # Sleep timer, salon vide, scheduler
    │   ├── authService.js                  # Auth scrypt + HMAC + rate-limit IP
    │   └── ytDlpHelper.js                  # Téléchargement/exécution automatique de yt-dlp
    ├── utils/
    │   ├── logger.js                       # Logs horodatés + masquage automatique des secrets
    │   ├── qrCodeSvg.js                    # Générateur QR Code SVG pur JS (ISO/IEC 18004)
    │   └── voiceHelper.js                  # Résolution salons vocaux & permissions Discord
    └── web/
        ├── webServer.js                    # Serveur HTTP natif + SSE + hot-rebind LAN
        ├── routes/                         # Routeurs API REST découpés par domaine
        │   ├── authRoutes.js
        │   ├── iptvRoutes.js
        │   ├── mediaRoutes.js
        │   ├── localDebridRoutes.js
        │   ├── playbackRoutes.js
        │   └── systemRoutes.js
        └── public/                         # Panel SPA zéro-dépendance (ES modules natifs)
            ├── index.html
            ├── app.js                      # Point d'entrée frontend (SSE, événements, bootstrap)
            ├── styles.css                  # Manifeste CSS (@import)
            ├── js/                         # core, playbackRender, iptvCatalog, mediaFeeds, statsAndRemote
            └── css/                        # base, components, player-catalog, panels-modals, media-hubs, stats-remote-responsive
```

---

## Installation & Démarrage

### Prérequis
- **Node.js v20+** (v22 LTS recommandée)
- **FFmpeg** (ex. `winget install --id Gyan.FFmpeg -e` sous Windows, ou `sudo apt install -y ffmpeg` sous Ubuntu)

### Windows (développement / usage local)

```powershell
npm install
copy .env.example .env
# Renseignez USER_TOKEN, OWNER_ID et vos paramètres IPTV dans .env
npm start
```

Le panel web est ensuite accessible sur **`http://127.0.0.1:3000`** (et sur le réseau Wi-Fi local si la télécommande smartphone est activée dans **Paramètres**).

### Ubuntu Linux (déploiement 24/7 via `systemd`)

```bash
sudo apt update && sudo apt install -y ffmpeg build-essential python3 git curl
npm install --omit=dev
cp .env.example .env
nano .env

sudo cp deploy/discord-iptv.service /etc/systemd/system/discord-iptv.service
sudo systemctl daemon-reload
sudo systemctl enable --now discord-iptv
sudo journalctl -u discord-iptv -f
```

---

## Tests & Vérifications

```bash
# Suite complète de tests unitaires, d'intégration HTTP et d'intégrité statique (isolée, sans toucher data/)
npm test

# Test bout-en-bout du pipeline FFmpeg -> NUT -> LibavDemuxer -> SPSVUIRewriter
npm run test:pipeline
# Ou sur une vraie chaîne IPTV configurée dans .env :
npm run test:pipeline -- "canal + foot"
```

---

## Commandes Discord principales (`!` par défaut)

| Catégorie | Commandes |
| :--- | :--- |
| **IPTV & Recherche** | `!iptv <nom\|#n>`, `!play <nom>`, `!search <mot-clé>`, `!epg [chaîne]`, `!refresh` |
| **Sources externes** | `!url <lien>`, `!twitch <chaîne>`, `!youtube <recherche\|lien>`, `!music` / `!spotify` / `!deezer` / `!ytm <recherche\|lien>` |
| **Contrôle lecture** | `!pause`, `!resume`, `!seek <mm:ss>`, `!volume <0-200>`, `!next`, `!stop`, `!leave` |
| **File & Watch Party** | `!queue` / `!q`, `!request` / `!sr <recherche>`, `!voteskip` / `!vs` |
| **Qualité & Système** | `!qualite <720p\|1080p> <30\|60>`, `!codec <h264\|vp8>`, `!timer <min\|off>`, `!status`, `!help` |

---

## Sécurité & Confidentialité

- Ne publiez **jamais** votre fichier `.env` ni votre dossier `data/` (déjà ignorés dans `.gitignore`).
- L'export de sauvegarde depuis l'onglet **Stats** génère un fichier `.json` garanti sans aucun secret (tokens, mots de passe, clés API et cookies sont exclus).
- Si vous déployez le panel sur un VPS (`WEB_HOST=0.0.0.0`), activez impérativement `WEB_AUTH_USER` et `WEB_AUTH_PASS` (et placez-le idéalement derrière un reverse proxy HTTPS).

## Licence

Distribué sous licence **MIT**. Voir [LICENSE](LICENSE) pour plus d'informations.

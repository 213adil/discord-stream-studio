<div align="center">

# 🎬 Discord Stream Studio — Streamer Média & Live Tout-en-Un pour Discord

[English](README.md) · **Français**

</div>

Application **Node.js (ESM, zéro bundler)** robuste, basse latence et multiplateforme (**Windows**, **Ubuntu Linux** & **Docker**) permettant de diffuser **toutes vos sources vidéo et audio** (Twitch, YouTube, Kick, Musique, Radios FM, ARTE, Animes, Vidéos locales, Cloud Debrid & IPTV) dans un salon vocal Discord (**Go Live WebRTC H.264/VP8 + DAVE E2EE**, ou mode **Audio seul** sans partage d'écran pour la musique), pilotée par un **panel web SPA temps réel (SSE)** et par des **commandes texte Discord**.

> ⚠️ **Avertissement légal & Conditions d'Utilisation :**
> - Ce projet est fourni à des fins **personnelles et éducatives uniquement**.
> - L'automatisation d'un compte utilisateur Discord (selfbot) est contraire aux Conditions d'Utilisation de Discord et expose le compte utilisé à un risque de suspension. Utilisez exclusivement un compte secondaire dédié, à vos propres risques.
> - Ce dépôt est un **lecteur / passerelle média générique** : il ne fournit **aucune playlist IPTV, aucun identifiant, ni aucun contenu protégé**. Utilisez uniquement des flux et contenus dont vous disposez légitimement des droits.

---

## 📸 Aperçu de l'interface

<p align="center">
  <img src="docs/screenshots/now-playing.png" alt="Discord Stream Studio — Lecture, Stream Deck & Hub Médias" width="100%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/stats-wrapped.png" alt="Statistiques Wrapped" width="100%" />
      <p align="center"><sub><b>Statistiques « Wrapped »</b> — Activité 14 jours & répartition par plateforme</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/remote-settings.png" alt="Télécommande Smartphone Wi-Fi & Sécurité" width="100%" />
      <p align="center"><sub><b>Télécommande Wi-Fi (PWA)</b> — QR Code hors-ligne, Auth & Backup sans secrets</sub></p>
    </td>
  </tr>
</table>

---

## Fonctionnalités principales

### Diffusion & Moteur FFmpeg / WebRTC
- **Go Live WebRTC** 720p / 1080p, 30 / 50 / 60 FPS (mode **Auto-FPS Sport / Gaming**), codecs **H.264** (`libx264`, **NVIDIA NVENC ULL CBR strict**, **Intel QSV**, **AMD AMF**, **VAAPI**) ou **VP8**.
- **Horloge A/V unifiée & anti-ralenti Windows** : compensation du timer Windows (`15.6 ms`), porte de démarrage IDR (0 ms de décalage A/V au zapping), immunité aux coupures Twitch/HLS (`asetpts=N/SR/TB`).
- **Mode Musique Audio seul** (par défaut, ~0.5 % CPU sans partage d'écran) ou **Carte TV Musique** pré-rendue en PNG avec pochette floutée et paroles synchronisées **LRCLIB** (`.ass`).
- **Studio & Contrôle VOD** : Enregistreur & Clip instantané `.mp4` (`-c:v copy`), écran **Pause / Entracte**, aperçu JPEG zéro-connexion, seek rapide, reprise automatique, pistes audio/sous-titres, volume dynamique (0–200 %), auto-next épisodes, overlays (masquage de logo + texte défilant), watchdog anti-freeze.

### Sources médias intégrées
- **IPTV** : Xtream Codes (Live, VOD, Séries, Animes, EPG, infos abonnement) & playlists M3U/M3U8, multi-profils basculables à chaud.
- **Plateformes Live & Vidéo** : Twitch, Kick, YouTube (InnerTube + `yt-dlp` auto-géré), ARTE.tv (Player v2 HLS), Animes officiels gratuits (YouTube ADN / Crunchyroll FR / Ani-One & France.tv), Clips Rapides (TikTok, X, Reddit, Instagram Reels, Twitch Clips, Vimeo, Dailymotion).
- **Musique & Radio** : YouTube Music, Spotify, Deezer, SoundCloud et Radios FM / Webradios.
- **Bibliothèque personnelle** : **Vidéothèque locale** (tri naturel `E1, E2, ..., E10`, anti-symlink) et **Cloud Debrid personnel** (Real-Debrid, AllDebrid, TorBox).

### Panel Web SPA, Sécurité & Automatisations
- **Interface temps réel** via Server-Sent Events (SSE), 4 thèmes (*Défaut, OLED, Cinéma, Néon*), Quick Deck personnalisable, zéro dépendance frontend.
- **Télécommande Smartphone Wi-Fi (PWA + QR Code SVG hors-ligne)** : bascule à chaud `127.0.0.1` ↔ `0.0.0.0`.
- **Sécurité durcie** : authentification `scrypt` en temps constant + cookie HMAC-SHA256 (`HttpOnly`), anti-bruteforce IP, protection CSRF (`Origin` / `Sec-Fetch-Site`), CSP, protection SSRF, garde CLI `yt-dlp` (`--`) et masquage automatique des secrets dans les logs et backups.
- **Statistiques « Wrapped » & Sauvegarde** : tableau de bord HTML/CSS pur + export/import `.json` garanti sans aucun secret.

---

## Installation & Démarrage

### Windows / Linux (local)

```bash
npm install
cp .env.example .env
# Renseignez USER_TOKEN, OWNER_ID et vos paramètres dans .env
npm start
```

### Docker Compose (VPS / NAS)

```bash
cp .env.example .env
docker compose up -d
```

### Ubuntu Linux (24/7 via `systemd`)

```bash
sudo apt update && sudo apt install -y ffmpeg build-essential python3 git curl
npm install --omit=dev
cp .env.example .env && nano .env

sudo cp deploy/discord-iptv.service /etc/systemd/system/discord-iptv.service
sudo systemctl daemon-reload
sudo systemctl enable --now discord-iptv
sudo journalctl -u discord-iptv -f
```

---

## Tests & Vérifications

```bash
npm test
npm run test:pipeline
```

## Licence

Distribué sous licence **MIT**. Voir [LICENSE](LICENSE).

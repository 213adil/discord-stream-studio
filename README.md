<div align="center">

# 🎬 Discord Stream Studio — All-in-One Go Live Media Streamer

**Ultra-low-latency Discord Go Live streamer (1080p @ 30/50/60 FPS, H.264 NVENC/x264 + DAVE E2EE) for Twitch, YouTube, Kick, Music, Radios, Local Videos, Cloud Debrid & IPTV — with a zero-dependency real-time SPA Web Control Panel & PWA Smartphone Remote.**

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-6d6af8.svg)](LICENSE)
[![Docker Ready](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![Frontend: Zero Dependencies](https://img.shields.io/badge/Frontend-Zero%20Bundler%20SPA-10b981.svg)](#architecture)
[![CI](https://github.com/213adil/Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer/actions/workflows/ci.yml/badge.svg)](https://github.com/213adil/Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer/actions/workflows/ci.yml)

**English** · [Français](README.fr.md)

</div>

> ⚠️ **Legal & Discord Terms of Service Disclaimer:**
> - This project is provided for **personal and educational use only**.
> - Automating a Discord user account (selfbot) violates Discord's Terms of Service and may result in account suspension. Use a dedicated secondary account at your own risk.
> - This repository is a **generic media player / streaming gateway**: it contains **no IPTV playlists, no credentials, and no copyrighted content**. Only stream sources you are legally authorized to access.

---

## 📸 Interface Preview

<p align="center">
  <img src="docs/screenshots/now-playing.png" alt="Discord Stream Studio — Now Playing, Stream Deck & Media Hub" width="100%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/stats-wrapped.png" alt="Wrapped Stats Dashboard" width="100%" />
      <p align="center"><sub><b>Wrapped Stats Dashboard</b> — 14-day activity, platform breakdown & top played</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/remote-settings.png" alt="Smartphone Wi-Fi Remote & Security" width="100%" />
      <p align="center"><sub><b>PWA Smartphone Wi-Fi Remote</b> — Offline QR Code, Auth & Secret-Free Backup</sub></p>
    </td>
  </tr>
</table>

---

## ✨ Why This Project?

Most Discord streaming scripts suffer from slow-motion playback on Windows, keyframe stutters on Discord WebRTC, massive buffer lag, or clunky CLI-only interfaces. **Discord Stream Studio** solves all of them out of the box:

| Category | Highlights |
| --- | --- |
| **🚀 Broadcast-Grade Pipeline** | Unified `SharedPlaybackClock` with Windows 15.6 ms timer compensation, IDR A/V startup gate (0 ms skew), **NVIDIA NVENC ULL strict CBR** (peaks < 65 KB at 1080p60), tuned **x264 / QSV / AMF / VAAPI**, and HLS discontinuity immunity (`asetpts`). |
| **🎨 Zero-Dependency SPA Panel** | Real-time **Server-Sent Events (SSE)** web control panel with 4 themes (*Default, OLED, Cinema, Neon*), live JPEG zero-connection preview, Quick Deck shortcuts, and **0 frontend build step**. |
| **📱 Smartphone Wi-Fi Remote (PWA)** | One-click hot-rebind (`127.0.0.1` ↔ `0.0.0.0`) with an **offline pure-JS SVG QR Code** and sticky mobile remote bar. |
| **📡 All-in-One Media Hub** | **IPTV** (Xtream Codes Live/VOD/Series/EPG + M3U/M3U8 multi-profiles), **Twitch**, **Kick**, **YouTube**, **ARTE.tv**, official free Anime catalogs, **Social Clips**, **Music** (YT Music, Spotify, Deezer, SoundCloud, FM Radios), **Local PC Video Library**, and **Personal Cloud Debrid** (Real-Debrid / AllDebrid / TorBox). |
| **🎧 Audio-Only Music & TV Card** | Streams music in **Voice Audio-Only** (~0.5% CPU, no screen-share needed) or as a pre-rendered PNG **Music TV Card** with synced **LRCLIB** lyrics. |
| **🎬 Studio Tools** | Instant **MP4 Recorder & Clipper** (`-c:v copy`, ~0% CPU), **Pause / Intermission Screen**, Watchdog auto-freeze recovery, live logo masking & scrolling text overlays, **Watch Party** (`!request` / `!voteskip`), **Wrapped Stats**, and secret-free `.json` Backup/Restore. |
| **🔒 Security Hardened** | Optional `scrypt` + HMAC-SHA256 `HttpOnly` auth, anti-bruteforce rate-limiting, CSRF/Origin & CSP headers, SSRF outbound URL guard, `yt-dlp` CLI option guard (`--`), and automatic secret redaction in logs & backups. |

---

## ⚡ Quick Start (3 Steps)

### Prerequisites
- **Node.js 20+** (v22 LTS recommended)
- **FFmpeg** (`winget install --id Gyan.FFmpeg -e` on Windows · `sudo apt install -y ffmpeg` on Ubuntu/Debian)

### Option A — Local (Windows / macOS / Linux)

```bash
git clone https://github.com/213adil/Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer.git
cd Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer
npm install
cp .env.example .env   # Fill USER_TOKEN, OWNER_ID, and your IPTV/media settings
npm start
```

Open **`http://127.0.0.1:3000`** in your browser.

### Option B — Docker Compose (Recommended for VPS / NAS / Self-Hosting)

```bash
git clone https://github.com/213adil/Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer.git
cd Discord-Stream-Studio-All-in-One-Go-Live-Media-Streamer
cp .env.example .env   # Fill USER_TOKEN, OWNER_ID, WEB_AUTH_USER & WEB_AUTH_PASS
docker compose up -d
```

### Option C — Ubuntu Linux 24/7 (`systemd`)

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

## 🎮 Discord Commands (`!` prefix by default)

| Category | Commands |
| --- | --- |
| **IPTV & Search** | `!iptv <name\|#n>`, `!play <name>`, `!search <keyword>`, `!epg [channel]`, `!refresh` |
| **External Sources** | `!url <link>`, `!twitch <channel>`, `!youtube <query\|link>`, `!music` / `!spotify` / `!deezer` / `!ytm <query\|link>` |
| **Playback Control** | `!pause`, `!resume`, `!seek <mm:ss>`, `!volume <0-200>`, `!next`, `!stop`, `!leave` |
| **Queue & Watch Party** | `!queue` / `!q`, `!request` / `!sr <query>`, `!voteskip` / `!vs` |
| **Quality & System** | `!qualite <720p\|1080p> <30\|60>`, `!codec <h264\|vp8>`, `!timer <min\|off>`, `!status`, `!help` |

---

## 🏗️ Architecture

```text
discord-iptv-streamer/
├── Dockerfile & docker-compose.yml       # Production container with Node 22 + FFmpeg
├── .github/workflows/ci.yml              # Automated test suite CI on push/PR
├── .env.example                          # Clean environment template (zero secrets)
├── deploy/discord-iptv.service           # Ubuntu systemd unit
├── scripts/test-pipeline.js              # End-to-end FFmpeg -> NUT -> Demuxer check
├── test/                                 # 46+ isolated unit, HTTP & security tests (node:test)
└── src/
    ├── index.js                          # Bootstrap & graceful lifecycle
    ├── config/config.js                  # .env validation & quality presets
    ├── commands/commandHandler.js        # Discord text commands & Watch Party
    ├── services/
    │   ├── streamManager.js              # Go Live WebRTC orchestration & watchdog
    │   ├── recorderService.js            # Zero-reencode MP4 recorder & clipper
    │   ├── stream/                       # smoothStreamRunner, ffmpegArgs, intermissionCard, musicTvCard
    │   ├── media/                        # Twitch, YouTube, Music, ARTE, Kick, Clips, Metadata
    │   ├── iptvService.js                # Xtream Codes / M3U / EPG / server-side series cache
    │   ├── debridService.js              # Personal Cloud Debrid (Real-Debrid / AllDebrid / TorBox)
    │   ├── localLibraryService.js        # Local video explorer & natural episode sorting
    │   ├── stateStore.js                 # JSON persistence & secret-free backup/restore
    │   ├── automationService.js          # Sleep timer, empty-voice auto-stop, scheduler
    │   ├── authService.js                # scrypt + HMAC-SHA256 cookies + anti-bruteforce
    │   └── ytDlpHelper.js                # Auto-managed yt-dlp binary & CLI-safe wrapper
    ├── utils/                            # logger (secret redaction), urlSecurity (SSRF), qrCodeSvg
    └── web/
        ├── webServer.js                  # Native HTTP + SSE + CSRF/CSP/Security headers
        ├── routes/                       # Modular REST API routers (6 domains)
        └── public/                       # Zero-dependency ES-module SPA (HTML/CSS/JS)
```

---

## 🧪 Testing & Verification

```bash
# Full automated test suite (unit, HTTP integration, security hardening & static checks — isolated from data/)
npm test

# Real FFmpeg -> NUT -> LibavDemuxer -> SPSVUIRewriter pipeline benchmark
npm run test:pipeline
```

---

## 🔒 Security & Privacy

- **Never commit `.env` or `data/`** (already excluded in `.gitignore`).
- **Backup exports** from the **Stats** tab automatically strip all credentials, API keys, cookies, auth hashes, and Xtream stream URLs.
- **VPS / LAN deployments:** always set `WEB_AUTH_USER` and `WEB_AUTH_PASS` (min. 8 characters) and put the panel behind an HTTPS reverse proxy (Nginx / Caddy) when exposing it outside localhost.

---

## 📄 License

Distributed under the **MIT License**. See [LICENSE](LICENSE) for details.

<div align="center">
  <sub>If you find this project useful, consider giving it a ⭐ on GitHub!</sub>
</div>

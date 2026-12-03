import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";


export const TWITCH_GQL_URL = "https://gql.twitch.tv/gql";
export const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
export const YT_INNERTUBE_WEB = "https://www.youtube.com/youtubei/v1";
export const YTM_INNERTUBE = "https://music.youtube.com/youtubei/v1";
export const DEEZER_API = "https://api.deezer.com";
export const LRCLIB_API = "https://lrclib.net/api";
export const RADIO_BROWSER_MIRRORS = [
  "https://de1.api.radio-browser.info",
  "https://at1.api.radio-browser.info",
  "https://nl1.api.radio-browser.info",
];

export const CURATED_FR_RADIOS = [
  {
    id: "fr-skyrock",
    name: "Skyrock",
    category: "rap",
    tags: "Rap · Hip-Hop · RnB",
    country: "FR",
    bitrate: 128,
    url: "https://icecast.skyrock.net/s/natio_mp3_128k",
    favicon: "https://skyrock.fm/favicon.ico",
  },
  {
    id: "fr-skyrock-klassiks",
    name: "Skyrock Klassiks",
    category: "rap",
    tags: "Rap FR Classique",
    country: "FR",
    bitrate: 128,
    url: "https://icecast.skyrock.net/s/klassiks_aac_64k",
    favicon: "https://skyrock.fm/favicon.ico",
  },
  {
    id: "fr-nrj",
    name: "NRJ France",
    category: "hits",
    tags: "Pop · Hits · Top 40",
    country: "FR",
    bitrate: 128,
    url: "https://scdn.nrjaudio.fm/adwz2/fr/30001/mp3_128.mp3",
    favicon: "https://www.nrj.fr/favicon.ico",
  },
  {
    id: "fr-funradio",
    name: "Fun Radio",
    category: "electro",
    tags: "Dance · Électro · Club",
    country: "FR",
    bitrate: 128,
    url: "https://streamer-01.rtl.fr/fun-1-44-128",
    favicon: "https://www.funradio.fr/favicon.ico",
  },
  {
    id: "fr-mouv",
    name: "Mouv'",
    category: "rap",
    tags: "Hip-Hop · Rap · Urbain",
    country: "FR",
    bitrate: 128,
    url: "https://icecast.radiofrance.fr/mouv-midfi.mp3",
    favicon: "https://www.radiofrance.fr/favicon.ico",
  },
  {
    id: "fr-franceinter",
    name: "France Inter",
    category: "info",
    tags: "Généraliste · Culture · Info",
    country: "FR",
    bitrate: 128,
    url: "https://icecast.radiofrance.fr/franceinter-midfi.mp3",
    favicon: "https://www.radiofrance.fr/favicon.ico",
  },
  {
    id: "fr-fip",
    name: "FIP",
    category: "jazz",
    tags: "Éclectique · Jazz · Soul · Sans pub",
    country: "FR",
    bitrate: 192,
    url: "https://icecast.radiofrance.fr/fip-hifi.aac",
    favicon: "https://www.radiofrance.fr/favicon.ico",
  },
  {
    id: "fr-fip-groove",
    name: "FIP Groove",
    category: "lofi",
    tags: "Funk · Soul · R&B · Chill",
    country: "FR",
    bitrate: 192,
    url: "https://icecast.radiofrance.fr/fipgroove-hifi.aac",
    favicon: "https://www.radiofrance.fr/favicon.ico",
  },
  {
    id: "fr-franceinfo",
    name: "Franceinfo",
    category: "info",
    tags: "Info en continu 24/7",
    country: "FR",
    bitrate: 128,
    url: "https://icecast.radiofrance.fr/franceinfo-midfi.mp3",
    favicon: "https://www.radiofrance.fr/favicon.ico",
  },
  {
    id: "fr-rmc",
    name: "RMC",
    category: "info",
    tags: "Sport · Foot · Débats",
    country: "FR",
    bitrate: 128,
    url: "https://audio.bfmtv.com/rmcradio_128.mp3",
    favicon: "https://rmc.bfmtv.com/favicon.ico",
  },
  {
    id: "fr-rtl",
    name: "RTL",
    category: "info",
    tags: "Généraliste · Actu · Sport",
    country: "FR",
    bitrate: 128,
    url: "https://streamer-01.rtl.fr/rtl-1-44-128",
    favicon: "https://www.rtl.fr/favicon.ico",
  },
  {
    id: "fr-nova",
    name: "Radio Nova",
    category: "lofi",
    tags: "Grand Mix · Groove · Indie",
    country: "FR",
    bitrate: 128,
    url: "https://novazz.ice.infomaniak.ch/novazz-128.mp3",
    favicon: "https://www.nova.fr/favicon.ico",
  },
  {
    id: "fr-nostalgie",
    name: "Nostalgie",
    category: "hits",
    tags: "Classiques · Années 70/80/90",
    country: "FR",
    bitrate: 128,
    url: "https://scdn.nrjaudio.fm/adwz2/fr/30601/mp3_128.mp3",
    favicon: "https://www.nostalgie.fr/favicon.ico",
  },
  {
    id: "fr-cheriefm",
    name: "Chérie FM",
    category: "hits",
    tags: "Pop Love · Variété",
    country: "FR",
    bitrate: 128,
    url: "https://scdn.nrjaudio.fm/adwz2/fr/30201/mp3_128.mp3",
    favicon: "https://www.cheriefm.fr/favicon.ico",
  },
  {
    id: "fr-fg",
    name: "Radio FG",
    category: "electro",
    tags: "House · Deep · Électro",
    country: "FR",
    bitrate: 128,
    url: "https://radiofg.impek.com/fg",
    favicon: "https://www.radiofg.com/favicon.ico",
  },
  {
    id: "lofi-chillhop",
    name: "Lofi 24/7 (Chillsky)",
    category: "lofi",
    tags: "Lofi Hip-Hop · Beats to Study/Relax",
    country: "INT",
    bitrate: 128,
    url: "https://stream.zeno.fm/0r0xa792kwzuv",
    favicon: "",
  },
  {
    id: "lofi-soma-groove",
    name: "SomaFM Groove Salad",
    category: "lofi",
    tags: "Ambient · Chillout · Downtempo",
    country: "US",
    bitrate: 128,
    url: "https://ice2.somafm.com/groovesalad-128-mp3",
    favicon: "https://somafm.com/favicon.ico",
  },
  {
    id: "jazz-radio-fr",
    name: "Jazz Radio France",
    category: "jazz",
    tags: "Jazz · Blues · Soul",
    country: "FR",
    bitrate: 128,
    url: "https://jazzradio.ice.infomaniak.ch/jazzradio-high.mp3",
    favicon: "https://www.jazzradio.fr/favicon.ico",
  },
];

export const ARTE_CATEGORY_PATHS = {
  home: "/fr/",
  cinema: "/fr/videos/cinema/",
  docs: "/fr/videos/documentaires-et-reportages/",
  histoire: "/fr/videos/histoire/",
  sciences: "/fr/videos/sciences/",
  culture: "/fr/videos/arts-et-culture/",
  concert: "/fr/videos/arte-concert/",
};

export const MUSIC_TMP_DIR = path.join(os.tmpdir(), "iptv-music-assets");

export function formatDurationSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (!s) return "";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

export function parseDurationLabelToSec(text) {
  const parts = String(text || "")
    .trim()
    .split(":")
    .map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

export function formatCompactNumber(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, "")} M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, "")} k`;
  return String(num);
}

export async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Formate un temps en secondes vers le format ASS `H:MM:SS.cc`.
 */
function formatAssTime(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function escapeAssText(text) {
  return String(text || "")
    .replaceAll("\\", "\\\\")
    .replaceAll("{", "(")
    .replaceAll("}", ")")
    .replace(/\r?\n/g, "\\N");
}

/**
 * Parse un texte LRC horodaté `[mm:ss.xx] ligne` en tableau trié `[{ timeSec, text }]`.
 */
export function parseLrcLyrics(lrcText) {
  const lines = String(lrcText || "").split(/\r?\n/);
  const entries = [];
  const timeRegex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (const rawLine of lines) {
    const times = [];
    let match;
    timeRegex.lastIndex = 0;
    while ((match = timeRegex.exec(rawLine)) !== null) {
      const min = Number.parseInt(match[1], 10);
      const sec = Number.parseInt(match[2], 10);
      const fracStr = match[3] || "0";
      const frac = Number.parseInt(fracStr.padEnd(3, "0").slice(0, 3), 10) / 1000;
      times.push(min * 60 + sec + frac);
    }
    const text = rawLine.replace(timeRegex, "").trim();
    if (!text) continue;
    for (const t of times) {
      entries.push({ timeSec: t, text });
    }
  }

  entries.sort((a, b) => a.timeSec - b.timeSec);
  return entries;
}

/**
 * Génère un fichier `.ass` de paroles synchronisées façon écran TV (ligne active brillante + aperçu ligne suivante).
 * Supporte un `seekOffsetSec` pour garder les paroles parfaitement synchronisées après un Seek !
 */
export async function generateSyncedAssFile(lrcEntries, { width = 1920, height = 1080, seekOffsetSec = 0, trackId = "track" } = {}) {
  if (!Array.isArray(lrcEntries) || lrcEntries.length === 0) return null;

  await fsp.mkdir(MUSIC_TMP_DIR, { recursive: true });
  const fontSizeMain = Math.max(26, Math.round(height * 0.046));
  const fontSizeNext = Math.max(18, Math.round(height * 0.03));
  const marginL = Math.round(width * 0.44);
  const marginR = Math.round(width * 0.05);
  const marginV = Math.round(height * 0.22);

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Active,Arial,${fontSizeMain},&H00FFFFFF,&H00FFFFFF,&H00090A14,&H80000000,1,0,0,0,100,100,0,0,1,2,1,4,${marginL},${marginR},${marginV},1`,
    `Style: Next,Arial,${fontSizeNext},&H70D0D5FF,&H70D0D5FF,&H00090A14,&H60000000,0,0,0,0,100,100,0,0,1,1,0,1,${marginL},${marginR},${Math.round(height * 0.16)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const dialogues = [];
  for (let i = 0; i < lrcEntries.length; i++) {
    const cur = lrcEntries[i];
    const next = lrcEntries[i + 1];
    const startSec = cur.timeSec - seekOffsetSec;
    const endSec = (next ? next.timeSec : cur.timeSec + 6) - seekOffsetSec;
    if (endSec <= 0.05) continue;

    const s = formatAssTime(Math.max(0, startSec));
    const e = formatAssTime(Math.max(0.2, endSec));
    dialogues.push(`Dialogue: 1,${s},${e},Active,,0,0,0,,${escapeAssText(cur.text)}`);
    if (next && next.text) {
      dialogues.push(`Dialogue: 0,${s},${e},Next,,0,0,0,,${escapeAssText(next.text)}`);
    }
  }

  if (dialogues.length === 0) return null;

  const hash = crypto
    .createHash("sha1")
    .update(`${trackId}-${seekOffsetSec}-${Date.now()}`)
    .digest("hex")
    .slice(0, 12);
  const assPath = path.join(MUSIC_TMP_DIR, `lyrics-${hash}.ass`);
  await fsp.writeFile(assPath, [...header, ...dialogues, ""].join("\n"), "utf8");
  return assPath;
}

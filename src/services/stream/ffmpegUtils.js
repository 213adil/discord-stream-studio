import fs from "node:fs";

/** Messages bénins classiques au démarrage d'un flux MPEG-TS IPTV pris en cours de GOP */
export const BENIGN_FFMPEG_PATTERNS = [
  /Increasing reorder buffer/i,
  /co located POCs unavailable/i,
  /mmco:\s*unref short failure/i,
  /number of reference frames .* exceeds max/i,
  /non-existing PPS/i,
  /non-existing SPS/i,
  /decode_slice_header error/i,
  /no frame!/i,
  /reference picture missing during reorder/i,
  /Missing reference picture/i,
  /SPS unavailable/i,
  /PPS unavailable/i,
  /PES packet size mismatch/i,
  /Packet corrupt/i,
  /Last message repeated/i,
  /Could not find codec parameters for stream \d+ \(Attachment:/i,
  /Consider increasing the value for the 'analyzeduration'/i,
  /More than \d+ frames duplicated/i,
  /deprecated pixel format used/i,
  /Found duplicated MOOV Atom/i,
  /Can't support the subtitle/i,
];

/** Police système détectée une seule fois pour drawtext (Windows + Ubuntu Linux) */
let cachedFontFile = undefined;

export function detectSystemFontFile() {
  if (cachedFontFile !== undefined) return cachedFontFile;

  const candidates =
    process.platform === "win32"
      ? [
          "C:/Windows/Fonts/arialbd.ttf",
          "C:/Windows/Fonts/arial.ttf",
          "C:/Windows/Fonts/segoeuib.ttf",
          "C:/Windows/Fonts/segoeui.ttf",
        ]
      : [
          "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
          "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
          "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
          "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
        ];

  for (const fontPath of candidates) {
    if (fs.existsSync(fontPath)) {
      cachedFontFile = fontPath;
      return cachedFontFile;
    }
  }
  cachedFontFile = null;
  return null;
}

/**
 * Échappe un chemin de fichier pour les filtres FFmpeg (drawtext fontfile / subtitles).
 */
export function escapeFilterPath(filePath) {
  return String(filePath || "")
    .replaceAll("\\", "/")
    .replaceAll(":", "\\:")
    .replaceAll("'", "\\'");
}

/**
 * Échappe un texte utilisateur pour FFmpeg drawtext (avec expansion=none pour autoriser '%' littéralement).
 * NB : dans un filtergraph FFmpeg, une apostrophe simple (') ne peut PAS être échappée par \' à l'intérieur de '...'
 * car \ est littéral entre quotes simples → on la remplace par l'apostrophe typographique (’).
 */
export function escapeDrawtext(text) {
  return String(text || "")
    .replace(/[\r\n]+/g, " ")
    .replaceAll("'", "\u2019")
    .replaceAll("\\", "\\\\")
    .replaceAll(":", "\\:")
    .replaceAll(",", "\\,")
    .replaceAll(";", "\\;")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

/**
 * Normalise une couleur hex (#RRGGBB) pour FFmpeg (0xRRGGBB).
 */
export function toFfmpegColor(hex, fallback = "#000000") {
  const clean = /^#[0-9a-fA-F]{6}$/.test(String(hex || "").trim())
    ? String(hex).trim()
    : fallback;
  return `0x${clean.slice(1)}`;
}

/**
 * Construit les filtres vidéo FFmpeg (drawbox + drawtext) pour :
 * - le masquage de logo / watermark dans 1 à 6 zones
 * - le texte fixe ou défilant à l'écran
 */
export function buildOverlayFilters(width, height, logoMask, screenText) {
  const filters = [];
  const fontFile = detectSystemFontFile();
  const fontOpt = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : "";

  // 1. Masquage de logo (drawbox + texte optionnel centré dans chaque zone)
  if (logoMask?.enabled && Array.isArray(logoMask.zones) && logoMask.zones.length > 0) {
    const wPct = Math.min(40, Math.max(5, Number(logoMask.widthPct) || 16)) / 100;
    const hPct = Math.min(30, Math.max(4, Number(logoMask.heightPct) || 9)) / 100;
    const boxW = Math.round(width * wPct);
    const boxH = Math.round(height * hPct);
    const padX = Math.round(width * 0.015);
    const padY = Math.round(height * 0.02);
    const boxColor = toFfmpegColor(logoMask.boxColor, "#000000");
    const textColor = toFfmpegColor(logoMask.textColor, "#ffffff");
    const maskText = String(logoMask.text || "").trim().slice(0, 60);

    const coordsMap = {
      "top-left": { x: padX, y: padY },
      "top-center": { x: Math.round((width - boxW) / 2), y: padY },
      "top-right": { x: width - boxW - padX, y: padY },
      "bottom-left": { x: padX, y: height - boxH - padY },
      "bottom-center": { x: Math.round((width - boxW) / 2), y: height - boxH - padY },
      "bottom-right": { x: width - boxW - padX, y: height - boxH - padY },
    };

    for (const zone of logoMask.zones) {
      const pos = coordsMap[zone];
      if (!pos) continue;
      filters.push(`drawbox=x=${pos.x}:y=${pos.y}:w=${boxW}:h=${boxH}:color=${boxColor}@1.0:t=fill`);

      if (maskText) {
        const fontSize = Math.max(14, Math.round(boxH * 0.34));
        const tx = `${pos.x}+(${boxW}-tw)/2`;
        const ty = `${pos.y}+(${boxH}-th)/2`;
        filters.push(
          `drawtext=${fontOpt}expansion=none:text='${escapeDrawtext(maskText)}':fontcolor=${textColor}:fontsize=${fontSize}:x=${tx}:y=${ty}`
        );
      }
    }
  }

  // 2. Texte à l'écran (fixe ou défilant)
  if (screenText?.enabled && String(screenText.text || "").trim().length > 0) {
    const text = String(screenText.text).trim().slice(0, 150);
    const sizePct = Math.min(8, Math.max(2, Number(screenText.sizePct) || 3.5)) / 100;
    const fontSize = Math.max(16, Math.round(height * sizePct));
    const textColor = toFfmpegColor(screenText.textColor, "#ffffff");
    const bgColor = toFfmpegColor(screenText.bgColor, "#000000");
    const bgOpacity = Math.min(1, Math.max(0, Number(screenText.bgOpacity ?? 0.65)));
    const padX = Math.round(width * 0.025);
    const padY = Math.round(height * 0.03);
    const pos = screenText.position || "bottom";

    let yExpr = `h-th-${padY}`;
    if (pos.startsWith("top")) yExpr = `${padY}`;

    let xExpr;
    if (screenText.scrolling) {
      xExpr = `w-mod(t*130\\,w+tw)`;
    } else if (pos.endsWith("left")) {
      xExpr = `${padX}`;
    } else if (pos.endsWith("right")) {
      xExpr = `w-tw-${padX}`;
    } else {
      xExpr = `(w-tw)/2`;
    }

    const boxPart = bgOpacity > 0 ? `:box=1:boxcolor=${bgColor}@${bgOpacity.toFixed(2)}:boxborderw=10` : "";
    filters.push(
      `drawtext=${fontOpt}expansion=none:text='${escapeDrawtext(text)}':fontcolor=${textColor}:fontsize=${fontSize}:x=${xExpr}:y=${yExpr}${boxPart}`
    );
  }

  return filters;
}

/**
 * Parse une durée FFmpeg "HH:MM:SS.xx" en secondes.
 */
export function parseHmsToSeconds(hms) {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(hms || ""));
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * Correspondance souple entre codes de langues ISO-639 (fr/fre/fra, en/eng, es/spa, ar/ara, etc.).
 */
export function matchesLanguage(trackLang, trackTitle, wantedLang) {
  const w = String(wantedLang || "").toLowerCase().trim();
  if (!w || w === "auto" || w === "off") return false;

  const aliases = {
    fr: ["fr", "fre", "fra", "french", "francais", "français", "vf", "vff", "vfq"],
    en: ["en", "eng", "english", "anglais", "vo"],
    es: ["es", "spa", "spanish", "espagnol"],
    de: ["de", "ger", "deu", "german", "allemand"],
    it: ["it", "ita", "italian", "italien"],
    pt: ["pt", "por", "portuguese", "portugais"],
    ar: ["ar", "ara", "arabic", "arabe"],
    ja: ["ja", "jpn", "japanese", "japonais"],
  };

  const targets = aliases[w] || [w];
  const hay = `${trackLang || ""} ${trackTitle || ""}`.toLowerCase();
  return targets.some((t) => new RegExp(`(^|[^a-z])${t}([^a-z]|$)`).test(hay));
}

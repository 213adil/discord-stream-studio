import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectSystemFontFile, escapeDrawtext, escapeFilterPath } from "./ffmpegUtils.js";

/**
 * Construit les filtres de la carte TV statique Musique (fond flouté rapide 160x90 + pochette + textes).
 */
export function buildMusicTvStaticFilterGraph(channel, { width, height, hasLyrics = false, nextUpTitle = "" }) {
  const meta = channel.musicMeta || {};
  const hasCover = Boolean(meta.coverPath && fs.existsSync(meta.coverPath));
  const fontFile = detectSystemFontFile();
  const fontArg = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : "";

  const providerColors = {
    spotify: "#1db954",
    deezer: "#a238ff",
    ytmusic: "#ff334b",
    soundcloud: "#ff5500",
    radio: "#00c2ff",
  };
  const accentHex = providerColors[meta.provider] || "#9a7dff";
  const coverSize = Math.round(height * 0.44);
  const leftX = Math.round(width * 0.06);
  const coverY = Math.round(height * 0.17);
  const textY = coverY + coverSize + Math.round(height * 0.04);

  const safeProvider = escapeDrawtext(meta.providerLabel || "MUSIQUE");
  const safeTitle = escapeDrawtext((meta.title || channel.name || "Musique").slice(0, 44));
  const safeArtist = escapeDrawtext((meta.artist || "").slice(0, 48));
  const safeAlbum = escapeDrawtext((meta.album || "").slice(0, 48));

  const titlePx = Math.max(22, Math.round(height * 0.036));
  const artistPx = Math.max(17, Math.round(height * 0.025));
  const badgePx = Math.max(13, Math.round(height * 0.018));

  const overlays = [];
  // Badge plateforme coloré au-dessus de la pochette
  overlays.push(
    `drawbox=x=${leftX}:y=${Math.round(height * 0.1)}:w=${Math.round(width * 0.11)}:h=${Math.round(height * 0.036)}:color=${accentHex}@0.9:t=fill`
  );
  overlays.push(
    `drawtext=${fontArg}expansion=none:text='${safeProvider}':x=${leftX + Math.round(width * 0.014)}:y=${Math.round(height * 0.109)}:fontsize=${badgePx}:fontcolor=#ffffff`
  );
  // Titre + Artiste + Album sous la pochette
  overlays.push(
    `drawtext=${fontArg}expansion=none:text='${safeTitle}':x=${leftX}:y=${textY}:fontsize=${titlePx}:fontcolor=#ffffff`
  );
  if (safeArtist) {
    overlays.push(
      `drawtext=${fontArg}expansion=none:text='${safeArtist}':x=${leftX}:y=${textY + titlePx + 10}:fontsize=${artistPx}:fontcolor=#c7cbdf`
    );
  }
  if (safeAlbum) {
    overlays.push(
      `drawtext=${fontArg}expansion=none:text='${safeAlbum}':x=${leftX}:y=${textY + titlePx + artistPx + 20}:fontsize=${Math.max(14, Math.round(artistPx * 0.8))}:fontcolor=#8d92ab`
    );
  }

  // Ligne séparatrice verticale si paroles présentes ou indication discrète
  if (hasLyrics) {
    overlays.push(
      `drawbox=x=${Math.round(width * 0.41)}:y=${Math.round(height * 0.14)}:w=2:h=${Math.round(height * 0.72)}:color=#ffffff@0.12:t=fill`
    );
  } else {
    const noLyrText = escapeDrawtext("♪  Lecture audio haute qualité");
    overlays.push(
      `drawtext=${fontArg}expansion=none:text='${noLyrText}':x=${Math.round(width * 0.48)}:y=${Math.round(height * 0.48)}:fontsize=${artistPx}:fontcolor=#9da3c2`
    );
  }

  // Bandeau discret « À suivre : ... » en bas de l'écran TV si un morceau est en file d'attente
  const cleanNextUp = String(nextUpTitle || "").trim();
  if (cleanNextUp) {
    const safeNext = escapeDrawtext(`À suivre : ${cleanNextUp.slice(0, 62)}`);
    const barH = Math.round(height * 0.055);
    const barY = height - barH - Math.round(height * 0.03);
    overlays.push(`drawbox=x=${leftX}:y=${barY}:w=${width - leftX * 2}:h=${barH}:color=#07070b@0.62:t=fill`);
    overlays.push(
      `drawtext=${fontArg}expansion=none:text='${safeNext}':x=${leftX + 18}:y=${barY + Math.round((barH - badgePx) / 2)}:fontsize=${badgePx}:fontcolor=#c7cbdf`
    );
  }

  return { hasCover, overlays };
}

/**
 * Pré-rend l'écran TV statique Musique UNE SEULE FOIS en une image PNG (en ~100-300ms),
 * afin que FFmpeg temps réel n'ait plus aucun flou/scale/drawtext à recalculer 15x par seconde !
 */
export async function renderMusicTvCardImage(
  ffmpegPath,
  channel,
  { width = 1920, height = 1080, hasLyrics = false, nextUpTitle = "" } = {}
) {
  const { hasCover, overlays } = buildMusicTvStaticFilterGraph(channel, {
    width,
    height,
    hasLyrics,
    nextUpTitle,
  });

  const coverSize = Math.round(height * 0.44);
  const leftX = Math.round(width * 0.06);
  const coverY = Math.round(height * 0.17);
  const meta = channel.musicMeta || {};

  const outDir = path.join(os.tmpdir(), "discord-iptv-music-cards");
  await fs.promises.mkdir(outDir, { recursive: true });
  const hash = crypto
    .createHash("sha1")
    .update(`${channel.id}|${width}x${height}|${hasLyrics}|${nextUpTitle}|${Date.now()}`)
    .digest("hex")
    .slice(0, 12);
  const outPath = path.join(outDir, `card-${hash}.png`);

  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  let filterComplex;
  if (hasCover) {
    args.push("-i", meta.coverPath);
    filterComplex =
      `[0:v]scale=160:90:force_original_aspect_ratio=increase,crop=160:90,gblur=sigma=4,scale=${width}:${height}:flags=bicubic,eq=brightness=-0.26:saturation=1.2,drawbox=x=0:y=0:w=${width}:h=${height}:color=#07070b@0.5:t=fill[bg];` +
      `[0:v]scale=${coverSize}:${coverSize}:force_original_aspect_ratio=increase,crop=${coverSize}:${coverSize}[cov];` +
      `[bg][cov]overlay=${leftX}:${coverY},${overlays.join(",")}[vout]`;
  } else {
    args.push("-f", "lavfi", "-i", `color=c=#0d0e1a:s=${width}x${height}:d=1`);
    filterComplex = `[0:v]${overlays.join(",")}[vout]`;
  }

  args.push("-filter_complex", filterComplex, "-map", "[vout]", "-frames:v", "1", outPath);

  await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let errText = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("Timeout pré-rendu carte TV Musique"));
    }, 6000);
    proc.stderr.on("data", (c) => (errText += c.toString("utf8")));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(outPath)) resolve();
      else reject(new Error(`Pré-rendu carte TV échoué (code=${code}): ${errText.trim()}`));
    });
  });

  return outPath;
}

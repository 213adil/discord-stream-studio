/**
 * Profils qualité pré-calibrés pour le streaming Discord Go Live (WebRTC).
 * Bitrates calculés pour un rendu net sur du sport/TV en direct sans saturer l'upload.
 */
export const QUALITY_PRESETS = {
  "720p_25": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 25,
    bitrateVideo: 2400,
    bitrateVideoMax: 2800,
  },
  "720p_30": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 30,
    bitrateVideo: 2800,
    bitrateVideoMax: 3200,
  },
  "720p_50": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 50,
    bitrateVideo: 4000,
    bitrateVideoMax: 4600,
  },
  "720p_60": {
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 60,
    bitrateVideo: 4500,
    bitrateVideoMax: 5200,
  },
  "1080p_25": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 25,
    bitrateVideo: 4000,
    bitrateVideoMax: 4600,
  },
  "1080p_30": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateVideo: 4500,
    bitrateVideoMax: 5200,
  },
  "1080p_50": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 50,
    bitrateVideo: 6000,
    bitrateVideoMax: 6800,
  },
  "1080p_60": {
    resolution: "1080p",
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateVideo: 6500,
    bitrateVideoMax: 7500,
  },
};

/**
 * Retourne un profil qualité valide à partir d'une résolution et d'un FPS.
 * @param {string} resolution - "720p" | "1080p"
 * @param {number|string} fps - 25 | 30 | 50 | 60
 */
export function resolveQualityPreset(resolution, fps) {
  const res = String(resolution || "").toLowerCase().trim();
  const parsedFps = Number(fps);
  const key = `${res}_${parsedFps}`;
  return QUALITY_PRESETS[key] || null;
}

import fs from "node:fs";
import { buildOverlayFilters, escapeFilterPath } from "./ffmpegUtils.js";
import { buildMusicTvStaticFilterGraph } from "./musicTvCard.js";

/**
 * Construit les arguments FFmpeg pour l'écran TV Musique (Spotify / Deezer / YT Music) :
 * - Utilise l'image de carte TV pré-rendue (0 flou / 0 drawtext en temps réel → >10x vitesse réelle !)
 * - Paroles synchronisées en temps réel (.ass via LRCLIB) à droite
 * - Encodage 15 FPS ultra-léger + Opus 48 kHz haute qualité
 */
export function buildMusicVisualFfmpegArgs(channel, quality, streamConfig, iptvConfig, playbackOpts = {}) {
  const { width, height } = quality;
  const { videoCodec, x264Preset, audioBitrate } = streamConfig;
  const fps = 15;
  const bitrateVideo = 1400;
  const gopSize = fps;
  const vbvBufSize = 700;

  const seekSec = Math.max(0, Math.floor(Number(playbackOpts.seekSec) || 0));
  const volumePercent = Math.min(200, Math.max(0, Number(playbackOpts.volumePercent ?? 100)));
  const assPath = playbackOpts.musicAssPath || null;
  const hasLyrics = Boolean(assPath && fs.existsSync(assPath));
  const cardPath = playbackOpts.musicCardPath || null;
  const hasPreRenderedCard = Boolean(cardPath && fs.existsSync(cardPath));
  const meta = channel.musicMeta || {};

  const userAgent = channel.headers?.["User-Agent"] || iptvConfig.userAgent;
  const referer = channel.headers?.["Referer"] || "";
  const cookieHeader = channel.headers?.["Cookie"] || "";
  const isHttp = /^https?:\/\//i.test(channel.url);
  const isHlsUrl = /\.m3u8(\?|$)|\/manifest\//i.test(String(channel.url || ""));
  const useAudioFilterSeek = seekSec > 0 && !channel.isLive && isHlsUrl;
  const inputReadrate = channel.isLive ? "1" : "1.05";

  const inputArgs = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-stats",
    "-stats_period",
    "2",
    "-thread_queue_size",
    "512",
  ];

  // Input 0 : flux audio
  // Sur HLS fMP4 (.m3u8, ex: SoundCloud), -ss avant -i fait sortir 0 frame à FFmpeg 6.x :
  // on utilise atrim=start=<sec> côté filtre audio (sans -readrate sur l'input 0 pour un seek <1s).
  if (seekSec > 0 && !channel.isLive && !useAudioFilterSeek) inputArgs.push("-ss", String(seekSec));
  if (!channel.isLive && !useAudioFilterSeek) inputArgs.push("-readrate", inputReadrate);
  if (isHttp) {
    inputArgs.push(
      "-user_agent",
      userAgent,
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "5",
      "-rw_timeout",
      "15000000"
    );
    const extraHeaders = [];
    if (referer) extraHeaders.push(`Referer: ${referer}`);
    if (cookieHeader) extraHeaders.push(`Cookie: ${cookieHeader}`);
    if (extraHeaders.length > 0) {
      inputArgs.push("-headers", `${extraHeaders.join("\r\n")}\r\n`);
    }
    if (channel.isLive && !/\.m3u8(\?|$)/i.test(String(channel.url || ""))) {
      inputArgs.push("-reconnect_at_eof", "1");
    }
  }
  inputArgs.push("-i", channel.url);

  const videoArgs = [];
  if (hasPreRenderedCard) {
    // Chemin ultra-rapide : carte TV statique déjà rendue en PNG !
    // CRITIQUE : -readrate identique à l'audio (évite que la boucle PNG ne sature max_muxing_queue_size
    // pendant un seek HTTP -ss lors du switch Audio-Seul -> Vidéo !).
    inputArgs.push("-thread_queue_size", "1024", "-readrate", inputReadrate);
    inputArgs.push("-loop", "1", "-framerate", String(fps), "-i", cardPath);
    if (hasLyrics) {
      videoArgs.push("-vf", `ass='${escapeFilterPath(assPath)}'`);
    }
    videoArgs.push("-map", "1:v:0", "-map", "0:a:0");
  } else {
    // Repli rapide (si pré-rendu absent) avec flou miniature 160x90
    const { hasCover, overlays } = buildMusicTvStaticFilterGraph(channel, {
      width,
      height,
      hasLyrics,
      nextUpTitle: playbackOpts.nextUpTitle || "",
    });
    if (hasLyrics) {
      overlays.push(`ass='${escapeFilterPath(assPath)}'`);
    }
    if (hasCover) {
      inputArgs.push("-thread_queue_size", "1024", "-readrate", inputReadrate);
      inputArgs.push("-loop", "1", "-framerate", String(fps), "-i", meta.coverPath);
      const coverSize = Math.round(height * 0.44);
      const leftX = Math.round(width * 0.06);
      const coverY = Math.round(height * 0.17);
      const filterComplex =
        `[1:v]scale=160:90:force_original_aspect_ratio=increase,crop=160:90,gblur=sigma=4,scale=${width}:${height}:flags=bicubic,eq=brightness=-0.26:saturation=1.2,drawbox=x=0:y=0:w=${width}:h=${height}:color=#07070b@0.5:t=fill[bg];` +
        `[1:v]scale=${coverSize}:${coverSize}:force_original_aspect_ratio=increase,crop=${coverSize}:${coverSize}[cov];` +
        `[bg][cov]overlay=${leftX}:${coverY},${overlays.join(",")}[vout]`;
      videoArgs.push("-filter_complex", filterComplex, "-map", "[vout]", "-map", "0:a:0");
    } else {
      inputArgs.push("-thread_queue_size", "1024", "-readrate", inputReadrate);
      inputArgs.push("-f", "lavfi", "-i", `color=c=#0d0e1a:s=${width}x${height}:r=${fps}`);
      videoArgs.push("-filter_complex", `[1:v]${overlays.join(",")}[vout]`, "-map", "[vout]", "-map", "0:a:0");
    }
  }

  videoArgs.push("-shortest", "-threads", "0", "-r", String(fps), "-fps_mode", "cfr");

  if (videoCodec === "VP8") {
    videoArgs.push(
      "-c:v", "libvpx", "-pix_fmt", "yuv420p", "-deadline", "realtime", "-cpu-used", "6",
      "-g", String(gopSize), "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else if (streamConfig.videoEncoder === "nvenc") {
    videoArgs.push(
      "-c:v", "h264_nvenc", "-preset", "p3", "-tune", "ull", "-rc", "cbr", "-cbr", "true",
      "-zerolatency", "1", "-rc-lookahead", "0", "-no-scenecut", "1", "-strict_gop", "1",
      "-multipass", "disabled", "-spatial-aq", "0", "-temporal-aq", "0",
      "-pix_fmt", "yuv420p", "-bf", "0", "-forced-idr", "1", "-g", String(gopSize),
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else {
    videoArgs.push(
      "-c:v", "libx264", "-preset", x264Preset, "-profile:v", "main", "-pix_fmt", "yuv420p",
      "-bf", "0", "-forced-idr", "1", "-g", String(gopSize), "-keyint_min", String(gopSize),
      "-sc_threshold", "0", "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`,
      "-x264-params", "sliced-threads=0:rc-lookahead=5:bframes=0:scenecut=0"
    );
  }

  const audioFilters = [];
  if (useAudioFilterSeek) audioFilters.push(`atrim=start=${seekSec},asetpts=PTS-STARTPTS`);
  if (volumePercent !== 100) audioFilters.push(`volume=${(volumePercent / 100).toFixed(2)}`);
  audioFilters.push("aresample=async=1000:min_hard_comp=0.100000:first_pts=0,asetpts=N/SR/TB");

  const audioArgs = [
    "-c:a", "libopus", "-ar", "48000", "-ac", "2",
    "-b:a", `${audioBitrate}k`, "-vbr", "on", "-application", "audio", "-frame_duration", "20",
    "-af", audioFilters.join(","),
  ];

  const outputArgs = [
    "-f", "nut", "-avoid_negative_ts", "make_zero", "-max_interleave_delta", "0",
    "-flush_packets", "1", "-max_muxing_queue_size", "1024", "pipe:1",
  ];

  return [...inputArgs, ...videoArgs, ...audioArgs, ...outputArgs];
}

/**
 * Construit les arguments FFmpeg Audio-Uniquement (Musique directement dans le vocal sans Go Live) :
 * - Aucun encodage vidéo (-vn) → ~0.5% CPU, 0% GPU
 * - Opus 48 kHz stéréo haute qualité → conteneur NUT
 */
export function buildMusicAudioOnlyFfmpegArgs(channel, streamConfig, iptvConfig, playbackOpts = {}) {
  const { audioBitrate } = streamConfig;
  const seekSec = Math.max(0, Math.floor(Number(playbackOpts.seekSec) || 0));
  const volumePercent = Math.min(200, Math.max(0, Number(playbackOpts.volumePercent ?? 100)));
  const userAgent = channel.headers?.["User-Agent"] || iptvConfig.userAgent;
  const referer = channel.headers?.["Referer"] || "";
  const cookieHeader = channel.headers?.["Cookie"] || "";
  const isHttp = /^https?:\/\//i.test(channel.url);
  const isHlsUrl = /\.m3u8(\?|$)|\/manifest\//i.test(String(channel.url || ""));
  const useAudioFilterSeek = seekSec > 0 && !channel.isLive && isHlsUrl;

  const inputArgs = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-stats",
    "-stats_period",
    "2",
    "-thread_queue_size",
    "512",
  ];

  if (seekSec > 0 && !channel.isLive && !useAudioFilterSeek) inputArgs.push("-ss", String(seekSec));
  if (!channel.isLive && !useAudioFilterSeek) inputArgs.push("-readrate", "1.05");
  if (isHttp) {
    inputArgs.push(
      "-user_agent",
      userAgent,
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "5",
      "-rw_timeout",
      "15000000"
    );
    const extraHeaders = [];
    if (referer) extraHeaders.push(`Referer: ${referer}`);
    if (cookieHeader) extraHeaders.push(`Cookie: ${cookieHeader}`);
    if (extraHeaders.length > 0) {
      inputArgs.push("-headers", `${extraHeaders.join("\r\n")}\r\n`);
    }
    if (channel.isLive && !/\.m3u8(\?|$)/i.test(String(channel.url || ""))) {
      inputArgs.push("-reconnect_at_eof", "1");
    }
  }
  inputArgs.push("-i", channel.url);

  const audioFilters = [];
  if (useAudioFilterSeek) audioFilters.push(`atrim=start=${seekSec},asetpts=PTS-STARTPTS`);
  if (volumePercent !== 100) audioFilters.push(`volume=${(volumePercent / 100).toFixed(2)}`);
  audioFilters.push("aresample=async=1000:min_hard_comp=0.100000:first_pts=0,asetpts=N/SR/TB");

  return [
    ...inputArgs,
    "-vn",
    "-sn",
    "-map",
    "0:a:0",
    "-c:a",
    "libopus",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-b:a",
    `${audioBitrate}k`,
    "-vbr",
    "on",
    "-application",
    "audio",
    "-frame_duration",
    "20",
    "-af",
    audioFilters.join(","),
    "-f",
    "nut",
    "-avoid_negative_ts",
    "make_zero",
    "-flush_packets",
    "1",
    "-max_muxing_queue_size",
    "1024",
    "pipe:1",
  ];
}

/**
 * Construit les arguments FFmpeg optimisés pour diffuser un flux IPTV / VOD / Série / Twitch / YouTube / Musique
 * vers @dank074/discord-video-stream v7 (conteneur NUT, H.264/VP8 WebRTC, Opus 48kHz).
 */
export function buildFfmpegArgs(iptvChannel, quality, streamConfig, iptvConfig, playbackOpts = {}) {
  if (iptvChannel.isMusic || iptvChannel.type === "music") {
    if (playbackOpts.audioOnly) {
      return buildMusicAudioOnlyFfmpegArgs(iptvChannel, streamConfig, iptvConfig, playbackOpts);
    }
    return buildMusicVisualFfmpegArgs(iptvChannel, quality, streamConfig, iptvConfig, playbackOpts);
  }

  const { width, height, fps, bitrateVideo } = quality;
  const { videoCodec, videoEncoder, x264Preset, audioBitrate } = streamConfig;
  const userAgent = iptvChannel.headers?.["User-Agent"] || iptvConfig.userAgent;
  const referer = iptvChannel.headers?.["Referer"] || "";
  const cookieHeader = iptvChannel.headers?.["Cookie"] || "";
  const isHttp = /^https?:\/\//i.test(iptvChannel.url);
  const hasSeparateAudio = Boolean(iptvChannel.audioUrl && iptvChannel.audioUrl !== iptvChannel.url);
  const isVod =
    iptvChannel.type === "vod" ||
    iptvChannel.type === "episode" ||
    (iptvChannel.type === "youtube" && !iptvChannel.isLive) ||
    Boolean(playbackOpts.forceVod);
  const gopSize = fps * 2; // Keyframe IDR toutes les 2s (divise par 2 la fréquence des pics IDR)
  const vbvBufSize = Math.max(800, Math.round(bitrateVideo * 0.25)); // VBV WebRTC (VP8/VAAPI/QSV/AMF)
  const x264VbvBufSize = Math.min(950, Math.max(500, Math.round(bitrateVideo * 0.15))); // VBV CBR strict libx264 (plafonne les pics IDR < 80 Ko)
  const nvencVbvBufSize = Math.min(850, Math.max(450, Math.round(bitrateVideo * 0.14))); // VBV strict NVENC (30/50/60fps) : plafonne les pics IDR < 70 Ko

  const seekSec = Math.max(0, Math.floor(Number(playbackOpts.seekSec) || 0));
  const audioIndex =
    Number.isInteger(playbackOpts.audioIndex) && playbackOpts.audioIndex >= 0
      ? playbackOpts.audioIndex
      : 0;
  const subtitleTrack = playbackOpts.subtitleTrack || null;
  const volumePercent = Math.min(200, Math.max(0, Number(playbackOpts.volumePercent ?? 100)));
  const logoMask = playbackOpts.logoMask || null;
  const screenText = playbackOpts.screenText || null;

  const cleanHeaderVal = (v) => String(v || "").replace(/[\r\n\0]+/g, "").trim();
  const safeReferer = cleanHeaderVal(referer);
  const safeCookieHeader = cleanHeaderVal(cookieHeader);
  const extraHeadersStr = [
    safeReferer ? `Referer: ${safeReferer}\r\n` : "",
    safeCookieHeader ? `Cookie: ${safeCookieHeader}\r\n` : "",
  ].join("");

  const pushHttpFlags = (arr, targetUrl = iptvChannel.url) => {
    const isHlsManifest =
      /\.m3u8(\?|$)|\/manifest\/|manifest-arte/i.test(String(targetUrl || "")) ||
      iptvChannel.provider === "arte" ||
      iptvChannel.provider === "francetv" ||
      iptvChannel.provider === "kick" ||
      iptvChannel.provider === "twitch" ||
      iptvChannel.type === "twitch";
    arr.push(
      "-user_agent",
      userAgent,
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "5",
      "-rw_timeout",
      "15000000"
    );
    if (!isHlsManifest && !isVod) {
      arr.push("-reconnect_at_eof", "1");
    }
    if (extraHeadersStr) {
      arr.push("-headers", extraHeadersStr);
    }
  };

  // --- 1. Flags d'entrée AVANT -i ---
  const inputArgs = [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-stats",
    "-stats_period",
    "2",
    "-thread_queue_size",
    "1024",
    "-fflags",
    "+discardcorrupt+genpts",
    "-err_detect",
    "ignore_err",
    "-probesize",
    "1200000",
    "-analyzeduration",
    "1200000",
  ];

  // Seek rapide côté serveur HTTP (avant -i) pour les films VOD, séries & vidéos YouTube
  if (isVod && seekSec > 0) {
    inputArgs.push("-ss", String(seekSec));
  }
  if (isVod) {
    inputArgs.push("-readrate", "1.05");
  }
  if (isHttp) {
    pushHttpFlags(inputArgs);
  }

  if (videoEncoder === "vaapi") {
    inputArgs.push("-vaapi_device", "/dev/dri/renderD128");
  }

  inputArgs.push("-i", iptvChannel.url);

  // Second input si flux adaptatif séparé (ex: YouTube 1080p vidéo + audio séparés)
  if (hasSeparateAudio) {
    inputArgs.push("-thread_queue_size", "512");
    if (isVod && seekSec > 0) inputArgs.push("-ss", String(seekSec));
    if (isVod) inputArgs.push("-readrate", "1.05");
    if (/^https?:\/\//i.test(iptvChannel.audioUrl)) {
      pushHttpFlags(inputArgs, iptvChannel.audioUrl);
    }
    inputArgs.push("-i", iptvChannel.audioUrl);
  }

  // --- 2. Chaîne de filtres vidéo (désentrelacement uniquement sur Live TV broadcast + scale + overlays + sous-titres) ---
  // Les flux web progressifs (Twitch, Kick, YouTube, ARTE, France.tv, Clips, VOD, Local) n'ont pas besoin de yadif
  // → économise ~25-35% CPU en 1080p60 et supprime 1 frame de latence !
  const needsDeinterlace =
    !isVod &&
    (iptvChannel.type === "live" || !iptvChannel.type) &&
    !["twitch", "kick", "youtube", "arte", "francetv", "clip", "debrid", "local"].includes(
      String(iptvChannel.provider || iptvChannel.type || "").toLowerCase()
    );
  const videoFilterChain = [];
  if (needsDeinterlace) {
    videoFilterChain.push(`yadif=mode=0:parity=-1:deint=1`);
  }
  videoFilterChain.push(
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=bicubic`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`
  );

  if (subtitleTrack && !subtitleTrack.isBitmap && subtitleTrack.srtFile) {
    videoFilterChain.push(
      `subtitles='${escapeFilterPath(subtitleTrack.srtFile)}':force_style='Fontsize=22,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2'`
    );
  }

  const overlayFilters = buildOverlayFilters(width, height, logoMask, screenText);
  if (overlayFilters.length > 0) {
    videoFilterChain.push(...overlayFilters);
  }
  // Aligne le PTS vidéo de départ sur 0 (identique à first_pts=0,asetpts=N/SR/TB côté audio) :
  // évite toute coupure son au démarrage ou décalage A/V sur Twitch/HLS/IPTV.
  videoFilterChain.push("setpts=PTS-STARTPTS");

  const useBitmapSubOverlay = Boolean(
    subtitleTrack && subtitleTrack.isBitmap && Number.isInteger(subtitleTrack.index)
  );
  const audioMapArg = hasSeparateAudio ? "1:a:0?" : `0:a:${audioIndex}?`;

  // --- 3. Mapping & filtre vidéo ---
  const videoArgs = [];
  if (useBitmapSubOverlay) {
    const postVaapi = videoEncoder === "vaapi" ? ",format=nv12,hwupload" : "";
    const filterComplex = `[0:v:0]${videoFilterChain.join(",")}[vbase];[0:s:${subtitleTrack.index}]scale=${width}:${height}[vsub];[vbase][vsub]overlay=0:0${postVaapi}[vout]`;
    videoArgs.push("-filter_complex", filterComplex, "-map", "[vout]", "-map", audioMapArg);
  } else {
    videoArgs.push("-map", "0:v:0", "-map", audioMapArg);
    const vf =
      videoEncoder === "vaapi"
        ? `${videoFilterChain.join(",")},format=nv12,hwupload`
        : videoFilterChain.join(",");
    videoArgs.push("-vf", vf);
  }

  videoArgs.push("-threads", "0", "-r", String(fps), "-fps_mode", "cfr");

  // --- 4. Encodeur vidéo ---
  if (videoCodec === "VP8") {
    videoArgs.push(
      "-c:v", "libvpx", "-pix_fmt", "yuv420p", "-deadline", "realtime", "-cpu-used", "6",
      "-lag-in-frames", "0", "-error-resilient", "1", "-auto-alt-ref", "0",
      "-g", String(gopSize), "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else if (videoEncoder === "nvenc") {
    videoArgs.push(
      "-c:v", "h264_nvenc", "-preset", "p3", "-tune", "ull", "-rc", "cbr", "-cbr", "true",
      "-zerolatency", "1", "-rc-lookahead", "0", "-no-scenecut", "1", "-strict_gop", "1",
      "-multipass", "disabled", "-spatial-aq", "0", "-temporal-aq", "0",
      "-pix_fmt", "yuv420p", "-bf", "0", "-forced-idr", "1", "-g", String(gopSize),
      "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${nvencVbvBufSize}k`
    );
  } else if (videoEncoder === "vaapi") {
    videoArgs.push(
      "-c:v", "h264_vaapi", "-bf", "0", "-g", String(gopSize),
      "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else if (videoEncoder === "amf") {
    videoArgs.push(
      "-c:v", "h264_amf", "-usage", "ultralowlatency", "-rc", "cbr", "-pix_fmt", "yuv420p",
      "-bf", "0", "-g", String(gopSize), "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else if (videoEncoder === "qsv") {
    videoArgs.push(
      "-c:v", "h264_qsv", "-preset", "veryfast", "-look_ahead", "0", "-pix_fmt", "nv12",
      "-bf", "0", "-forced-idr", "1", "-g", String(gopSize),
      "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${vbvBufSize}k`
    );
  } else {
    videoArgs.push(
      "-c:v", "libx264", "-preset", x264Preset, "-profile:v", "main", "-pix_fmt", "yuv420p",
      "-bf", "0", "-forced-idr", "1", "-g", String(gopSize), "-keyint_min", String(gopSize),
      "-sc_threshold", "0", "-force_key_frames", "expr:gte(t,n_forced*2)",
      "-b:v", `${bitrateVideo}k`, "-maxrate", `${bitrateVideo}k`, "-bufsize", `${x264VbvBufSize}k`,
      "-x264-params", "sliced-threads=0:rc-lookahead=0:bframes=0:scenecut=0:ipratio=1.02:nal-hrd=cbr:force-cfr=1:aq-mode=1:aq-strength=0.7:vbv-init=0.5"
    );
  }

  // --- 5. Audio Opus natif Discord + volume dynamique + anti-drift ---
  const audioFilters = [];
  if (volumePercent !== 100) {
    audioFilters.push(`volume=${(volumePercent / 100).toFixed(2)}`);
  }
  audioFilters.push("aresample=async=1000:min_hard_comp=0.100000:first_pts=0,asetpts=N/SR/TB");

  const audioArgs = [
    "-c:a", "libopus", "-ar", "48000", "-ac", "2",
    "-b:a", `${audioBitrate}k`, "-vbr", "on", "-application", "audio", "-frame_duration", "20",
    "-af", audioFilters.join(","),
  ];

  // --- 6. Conteneur NUT natif @dank074/discord-video-stream v7 ---
  const outputArgs = [
    "-f", "nut", "-avoid_negative_ts", "make_zero", "-max_interleave_delta", "0",
    "-flush_packets", "1", "-max_muxing_queue_size", "1024", "pipe:1",
  ];

  return [...inputArgs, ...videoArgs, ...audioArgs, ...outputArgs];
}


---
name: discord-stream-tuning
description: >-
  Diagnoses, optimizes, and verifies FFmpeg, NVENC/x264, HLS/MPEG-TS, and Discord Go Live
  WebRTC streaming quality (latency, freezes, slow-motion, keyframe spikes, A/V sync, and
  Non-monotonous DTS). Use whenever debugging or modifying streaming pipelines, FFmpeg flags,
  WebRTC pacing, or media playback stability in discord-iptv-streamer or similar Discord
  video/audio streaming bots.
---
# Discord Live Stream Quality & Stability Runbook

Follow this runbook whenever fixing freezes, latency, slow-motion (*ralenti*), keyframe spikes, A/V desync, or HLS/IPTV glitches in `discord-iptv-streamer`.

## 1. Fast Telemetry Triage (Read Logs Before Editing)

Inspect the `[Telemetry]` line (`FFmpeg(fps, br, spd) | WebRTC(state, vFps, aFps, kbps, max, drop)`) and match the symptom:

| Symptom in Logs                                                             | Root Cause                                                                                           | Fix Location                                                                                          |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `FFmpeg spd < 0.95x`                                                      | Encoder CPU/GPU bottleneck (e.g. heavy `gblur` filter or slow preset)                              | `src/services/stream/ffmpegArgs.js`, `musicTvCard.js`                                             |
| `FFmpeg spd > 1.3x` for >15s                                              | Oversized pipe buffers or unpurged Xtream initial burst                                              | `src/services/stream/smoothStreamRunner.js` (`highWaterMark`, `flushStaleLiveBurst`)            |
| `vFps < target` & `aFps < 50` with `spd >= 1.0x`                      | Windows 15.6 ms timer overshoot or premature clock reset                                             | `SmoothMediaWritable` (`SharedPlaybackClock`, `WIN_TIMER_SLACK_MS`)                             |
| `max > 90KB` (or `> 120KB` at 60fps)                                    | Loose VBV buffer causing UDP/RTP IDR bursts on Discord SFU                                           | `ffmpegArgs.js` (`nvencVbvBufSize`, `-strict_gop 1`, `-no-scenecut 1`)                        |
| `drop > 0` at startup or `PacingHandler` logged >2s late                | `createStream()` started after `demux()`, or `PacingHandler` patched after `setPacketizer()` | `runSmoothGoLiveStream` (parallel `createStream()` + `onWebRtcConn` before `setPacketizer()`) |
| `Non-monotonous DTS in output stream 0:1` → `aFps > 100`, `vFps < 2` | HLS ad/segment discontinuity (Twitch/Kick) sending backwards audio PTS                               | `ffmpegArgs.js` (`asetpts=N/SR/TB`) + `SmoothMediaWritable` monotonic PTS guard                 |
| Infinite reconnect loop on `.m3u8` (ARTE/Kick/Twitch/France.tv)           | `-reconnect_at_eof 1` passed on an HLS manifest                                                    | `ffmpegArgs.js` (`pushHttpFlags` → `isHlsManifest`)                                            |

## 2. Hard Invariants (Never Break These)

1. **NVENC (RTX GPU) Profile (`src/services/stream/ffmpegArgs.js`):**
   - Always use ultra-low-latency strict CBR:
     `-c:v h264_nvenc -preset p3 -tune ull -rc cbr -cbr true -zerolatency 1 -rc-lookahead 0 -no-scenecut 1 -strict_gop 1 -multipass disabled -spatial-aq 0 -temporal-aq 0 -pix_fmt yuv420p -bf 0 -forced-idr 1 -g <fps*2>`
   - Cap NVENC VBV strictly: `Math.min(850, Math.max(450, Math.round(bitrateVideo * 0.14)))` so IDR keyframes stay `< 85 KB` even at 1080p @ 60 FPS (6500 kbps).
2. **Audio Monotonicity (`ffmpegArgs.js`):**
   - Always end the audio filter chain with `aresample=async=1000:min_hard_comp=0.100000:first_pts=0,asetpts=N/SR/TB` so NUT muxing can never fail with `Non-monotonous DTS` on Twitch/HLS discontinuities.
   - Never pass `-reconnect_at_eof 1` on HLS manifests (`.m3u8`, `/manifest/`, `arte`, `francetv`, `kick`, `twitch`).
3. **WebRTC Pacing & Low Latency (`smoothStreamRunner.js` & `streamManager.js`):**
   - Always launch `streamer.createStream()` in parallel with `demux()` and call `onWebRtcConn(conn)` **before** `conn.setPacketizer(codecName)` so Windows `PacingHandler` (`x12`, min `60 Mbps`) is active on frame #1.
   - Keep Live buffers lean (`PassThrough` `512 KB`, `SmoothMediaWritable` `highWaterMark: 16` video / `24` audio) and run `flushStaleLiveBurst()` on Live connect.
   - Share a single `SharedPlaybackClock` between audio and video; only re-anchor on genuine stalls (`> 1200 ms`) or PTS jumps (`> 1500 ms`); never freeze video when `|vPts - aPts| > 500 ms`.
   - Compensate Windows 15.625 ms `setTimeout` granularity via `WIN_TIMER_SLACK_MS = 7` without busy-spinning CPU.
4. **Music & Visual Overlays:**
   - Default music playback to Audio Vocal only (`musicAudioOnly: true`, `-vn`) when enabled; when TV card visuals are active, pre-render static artwork once (`renderMusicTvCardImage`) instead of real-time 1080p `gblur`.
   - Always sanitize `'` → `\u2019` via `escapeDrawtext()` in FFmpeg `drawtext` filters.

## 3. Mandatory Verification Before Finishing

After any change to streaming, FFmpeg args, or media providers:

1. Run the full unit and integrity test suite:
   ```powershell
   npm test
   ```
   Confirm **0 failures** (including `smoothStreamRunner.test.js`, `ffmpegArgs.test.js`, and `projectIntegrity.test.js`).
2. Run the real FFmpeg → NUT → `LibavDemuxer` pipeline check:
   ```powershell
   npm run test:pipeline
   ```
   Verify:- `Warnings FFmpeg : 0`
   - `Taille frame max < 85 Ko`
   - `écart PTS début <= 40 ms`
   - `speed >= 1.5x` on synthetic 1080p test
3. Never modify `node_modules/` and never overwrite `data/panel-state.json` during tests.

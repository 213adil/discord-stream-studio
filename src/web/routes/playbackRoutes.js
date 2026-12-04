import { findOwnerVoiceChannel, resolveVoiceTarget } from "../../utils/voiceHelper.js";
import { safeDecodeUriComponent } from "../../utils/urlSecurity.js";

/**
 * Routes de contrôle de lecture : vocal, play/pause/resume/stop/leave/restart,
 * navigation épisodes, file d'attente (queue), seek, volume et pistes audio/sous-titres.
 */
export async function handlePlaybackRoutes({ req, res, urlObj, pathname, method }) {
    if (pathname === "/api/voice" && method === "GET") {
      const voice = await this._getVoiceSnapshot();
      return this._sendJson(res, 200, voice);
    }

    if (pathname === "/api/play" && method === "POST") {
      const body = await this._readJsonBody(req);
      const {
        type = "live",
        id,
        episode,
        url,
        title,
        seriesContext = null,
        guildId,
        channelId,
        startAtSec = 0,
        autoResume = true,
      } = body;

      const voiceTarget = await this._resolvePanelVoiceTarget(guildId, channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }

      if (type === "custom" && url) {
        await this.streamManager.startCustomUrl(voiceTarget.target, {
          url,
          title,
          startAtSec,
        });
        const st = this.streamManager.getStatus();
        this.stateStore.recordEvent({
          type: "play",
          title: `URL directe : ${st.channel?.name || title || "Flux"}`,
          details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}`,
          source: "panel",
        });
        return this._sendJson(res, 200, { ok: true, status: this._enrichStatus(st) });
      }

      // Résolution du flux (chaîne live, film VOD ou épisode de série — toujours résolu côté serveur)
      let playable = null;
      let resolvedSeriesContext = seriesContext;
      if (type === "episode") {
        const sid = episode?.seriesId || body.seriesId || seriesContext?.seriesId || "";
        const eid = episode?.id || id || "";
        const epResolved = await this.iptvService.resolveSeriesEpisode(sid, eid);
        if (epResolved) {
          playable = epResolved.playable;
          resolvedSeriesContext = epResolved.seriesContext;
        }
      } else {
        playable = await this.iptvService.findItemById(type, id);
      }

      if (!playable) {
        return this._sendJson(res, 404, { error: "Média introuvable dans le catalogue IPTV." });
      }

      const fallbackCandidates =
        playable.type === "live"
          ? await this.iptvService.getFallbackCandidates(playable, 3)
          : [];

      await this.streamManager.startChannel(voiceTarget.target, playable, {
        fallbackCandidates,
        startAtSec,
        autoResume,
        seriesContext: resolvedSeriesContext,
      });
      const q = this.streamManager.quality;
      this.stateStore.recordEvent({
        type: "play",
        title: `Lecture lancée : ${playable.name}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name} (${q.resolution} @ ${q.fps}fps)`,
        source: "panel",
      });

      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname === "/api/play-url" && method === "POST") {
      const body = await this._readJsonBody(req);
      const voiceTarget = await this._resolvePanelVoiceTarget(body.guildId, body.channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }
      await this.streamManager.startCustomUrl(voiceTarget.target, {
        url: body.url,
        title: body.title,
        startAtSec: body.startAtSec || 0,
      });
      const st = this.streamManager.getStatus();
      this.stateStore.recordEvent({
        type: "play",
        title: `URL directe : ${st.channel?.name || "Flux"}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, status: this._enrichStatus(st) });
    }

    if (pathname === "/api/preview.jpg" && method === "GET") {
      const force = urlObj.searchParams.get("force") === "1";
      const jpegBuf = await this.streamManager.getLivePreviewJpeg({ force });
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Content-Length": jpegBuf.length,
      });
      res.end(jpegBuf);
      return true;
    }

    if (pathname === "/api/recorder/status" && method === "GET") {
      if (!this.recorderService) return this._sendJson(res, 503, { error: "Enregistreur indisponible." });
      const files = await this.recorderService.listRecordings();
      return this._sendJson(res, 200, { ...this.recorderService.getStatus(), files });
    }

    if (pathname === "/api/recorder/start" && method === "POST") {
      if (!this.recorderService) return this._sendJson(res, 503, { error: "Enregistreur indisponible." });
      const body = await this._readJsonBody(req);
      const ch = this.streamManager.state?.channel;
      if (!ch?.url) return this._sendJson(res, 400, { error: "Aucun flux actif à enregistrer." });
      const status = await this.recorderService.startRecording(ch, {
        durationSec: Number(body.durationSec) || 0,
        isClip: Boolean(body.isClip),
      });
      return this._sendJson(res, 200, { ok: true, recorder: status });
    }

    if (pathname === "/api/recorder/clip" && method === "POST") {
      if (!this.recorderService) return this._sendJson(res, 503, { error: "Enregistreur indisponible." });
      const body = await this._readJsonBody(req);
      const ch = this.streamManager.state?.channel;
      if (!ch?.url) return this._sendJson(res, 400, { error: "Aucun flux actif à cliper." });
      const durationSec = Math.min(180, Math.max(10, Number(body.durationSec) || 30));
      const status = await this.recorderService.startRecording(ch, { durationSec, isClip: true });
      return this._sendJson(res, 200, { ok: true, recorder: status });
    }

    if (pathname === "/api/recorder/stop" && method === "POST") {
      if (!this.recorderService) return this._sendJson(res, 503, { error: "Enregistreur indisponible." });
      const result = await this.recorderService.stopRecording();
      return this._sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname.startsWith("/api/recorder/") && method === "DELETE") {
      if (!this.recorderService) return this._sendJson(res, 503, { error: "Enregistreur indisponible." });
      const fileName = safeDecodeUriComponent(pathname.slice("/api/recorder/".length));
      const files = await this.recorderService.deleteRecording(fileName);
      return this._sendJson(res, 200, { ok: true, files });
    }

    if (pathname === "/api/pause" && method === "POST") {
      const body = await this._readJsonBody(req).catch(() => ({}));
      const resPause = await this.streamManager.pause({ customMessage: body.customMessage || "" });
      this.stateStore.recordEvent({
        type: "pause",
        title: resPause.status.intermissionActive
          ? `Entracte : ${resPause.status.channel?.name || "Flux"}`
          : `Pause : ${resPause.status.channel?.name || "VOD"}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, status: this._enrichStatus(resPause.status) });
    }

    if (pathname === "/api/resume" && method === "POST") {
      const resResume = await this.streamManager.resume();
      this.stateStore.recordEvent({
        type: "resume",
        title: `Reprise : ${resResume.status.channel?.name || "VOD"}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, status: this._enrichStatus(resResume.status) });
    }

    if (pathname === "/api/next" && method === "POST") {
      const body = await this._readJsonBody(req);
      let overrideTarget = null;
      if (body.guildId && body.channelId) {
        overrideTarget = await resolveVoiceTarget(this.client, body.guildId, body.channelId);
      } else if (!this.streamManager.voiceState.channelId) {
        overrideTarget = await findOwnerVoiceChannel(this.client, this.config.discord.ownerId);
      }
      const result = await this.streamManager.playNext(overrideTarget);
      this.stateStore.recordEvent({
        type: "next",
        title: `Suivant (${result.source}) : ${result.item.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        source: result.source,
        status: this._enrichStatus(result.status),
        queue: this.streamManager.getQueue(),
      });
    }

    if (pathname === "/api/prev" && method === "POST") {
      const result = await this.streamManager.playAdjacentEpisode(-1);
      this.stateStore.recordEvent({
        type: "prev",
        title: `Épisode précédent : ${result.episode.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(result.status),
      });
    }

    // --- File d'attente (Queue) ---
    if (pathname === "/api/queue" && method === "GET") {
      return this._sendJson(res, 200, { queue: this.streamManager.getQueue() });
    }

    if (pathname === "/api/queue/add" && method === "POST") {
      const body = await this._readJsonBody(req);
      const { item, queue } = this.streamManager.enqueue(body);
      this.stateStore.recordEvent({
        type: "queue",
        title: `Ajouté à la file : ${item.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, item, queue });
    }

    if (pathname === "/api/queue/move" && method === "POST") {
      const body = await this._readJsonBody(req);
      const queue = this.streamManager.moveInQueue(body.queueId, Number(body.delta) || 0);
      return this._sendJson(res, 200, { ok: true, queue });
    }

    if (pathname === "/api/queue/clear" && method === "POST") {
      const queue = this.streamManager.clearQueue();
      return this._sendJson(res, 200, { ok: true, queue });
    }

    if (pathname === "/api/queue/shuffle" && method === "POST") {
      const queue = this.streamManager.shuffleQueue();
      return this._sendJson(res, 200, { ok: true, queue });
    }

    if (pathname === "/api/queue/loop" && method === "POST") {
      const body = await this._readJsonBody(req);
      const loopMode = this.streamManager.setLoopMode(body.mode);
      return this._sendJson(res, 200, {
        ok: true,
        loopMode,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname.startsWith("/api/queue/") && method === "DELETE") {
      const queueId = decodeURIComponent(pathname.slice("/api/queue/".length));
      const queue = this.streamManager.removeFromQueue(queueId);
      return this._sendJson(res, 200, { ok: true, queue });
    }

    if (pathname === "/api/seek" && method === "POST") {
      const body = await this._readJsonBody(req);
      const resSeek = await this.streamManager.seek(body.seconds);
      this.stateStore.recordEvent({
        type: "seek",
        title: `Seek VOD à ${resSeek.positionSec}s`,
        details: resSeek.status.channel?.name || "",
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        positionSec: resSeek.positionSec,
        status: this._enrichStatus(resSeek.status),
      });
    }

    if (pathname === "/api/volume" && method === "POST") {
      const body = await this._readJsonBody(req);
      const result = await this.streamManager.setVolume(body.volume);
      this.stateStore.recordEvent({
        type: "volume",
        title: `Volume réglé à ${result.volume}%`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        volume: result.volume,
        restarted: result.restarted,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname === "/api/tracks" && method === "POST") {
      const body = await this._readJsonBody(req);
      const result = await this.streamManager.setTracks({
        audioIndex: body.audioIndex,
        subtitleIndex: body.subtitleIndex,
      });
      this.stateStore.recordEvent({
        type: "tracks",
        title: "Piste audio / sous-titres modifiée",
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(result.status),
      });
    }

    if (pathname === "/api/stop" && method === "POST") {
      const current = this.streamManager.getStatus();
      await this.streamManager.stopStream();
      this.stateStore.recordEvent({
        type: "stop",
        title: `Stream arrêté${current.channel?.name ? ` : ${current.channel.name}` : ""}`,
        details: current.voice?.channelName
          ? `${current.voice.guildName} · ${current.voice.channelName}`
          : "",
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname === "/api/leave" && method === "POST") {
      await this.streamManager.leaveVoice();
      this.stateStore.recordEvent({
        type: "leave",
        title: "Déconnexion du salon vocal",
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname === "/api/restart" && method === "POST") {
      const current = this.streamManager.getStatus();
      if (current.channel && current.voice.guildId && current.voice.channelId) {
        const target = await resolveVoiceTarget(
          this.client,
          current.voice.guildId,
          current.voice.channelId
        );
        if (target) {
          await this.streamManager.startChannel(target, current.channel);
        }
      } else {
        await this.streamManager.leaveVoice();
      }
      this.stateStore.recordEvent({
        type: "restart",
        title: "Redémarrage du flux / session vocale",
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }
  return false;
}

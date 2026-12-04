import { safeDecodeUriComponent } from "../../utils/urlSecurity.js";

/**
 * Routes Vidéothèque locale PC (/api/local/*) et Cloud Debrid personnel (/api/debrid/*).
 */
export async function handleLocalDebridRoutes({ req, res, urlObj, pathname, method }) {
    // --- 📁 VIDÉOTHÈQUE LOCALE (Explorateur de dossiers PC) ---
    if (pathname === "/api/local/library" && method === "GET") {
      if (!this.localLibrary) return this._sendJson(res, 503, { error: "Service vidéothèque locale indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const folder = urlObj.searchParams.get("folder") || "";
      const force = urlObj.searchParams.get("force") === "1";
      const data = await this.localLibrary.scan({ force, q, folder });
      return this._sendJson(res, 200, data);
    }

    if (pathname === "/api/local/folders" && method === "POST") {
      if (!this.localLibrary) return this._sendJson(res, 503, { error: "Service vidéothèque locale indisponible." });
      const body = await this._readJsonBody(req);
      await this.localLibrary.addFolder(body.path);
      const data = await this.localLibrary.scan({ force: true });
      return this._sendJson(res, 200, { ok: true, ...data });
    }

    if (pathname === "/api/local/folders/remove" && method === "POST") {
      if (!this.localLibrary) return this._sendJson(res, 503, { error: "Service vidéothèque locale indisponible." });
      const body = await this._readJsonBody(req);
      this.localLibrary.removeFolder(body.path);
      const data = await this.localLibrary.scan({ force: true });
      return this._sendJson(res, 200, { ok: true, ...data });
    }

    if (pathname === "/api/local/play" && method === "POST") {
      if (!this.localLibrary) return this._sendJson(res, 503, { error: "Service vidéothèque locale indisponible." });
      const body = await this._readJsonBody(req);
      const voiceTarget = await this._resolvePanelVoiceTarget(body.guildId, body.channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }
      const { playable, seriesContext } = await this.localLibrary.resolveLocalPlayable(body.fileId);
      await this.streamManager.startChannel(voiceTarget.target, playable, {
        autoResume: true,
        seriesContext,
      });
      this.stateStore.recordEvent({
        type: "local",
        title: `Fichier local : ${playable.name}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    // --- CLOUD DEBRID (Real-Debrid / AllDebrid / TorBox) ---
    if (pathname === "/api/debrid/status" && method === "GET") {
      if (!this.debridService) return this._sendJson(res, 503, { error: "Service débrideur indisponible." });
      const status = await this.debridService.getAccountStatus();
      return this._sendJson(res, 200, status);
    }

    if (pathname === "/api/debrid/cloud" && method === "GET") {
      if (!this.debridService) return this._sendJson(res, 503, { error: "Service débrideur indisponible." });
      const q = urlObj.searchParams.get("q") || "";
      const status = await this.debridService.getAccountStatus();
      if (!status.connected) {
        return this._sendJson(res, 200, { account: status, items: [] });
      }
      const items = await this.debridService.listCloudItems(q);
      return this._sendJson(res, 200, { account: status, items });
    }

    if (pathname === "/api/debrid/magnet" && method === "POST") {
      if (!this.debridService) return this._sendJson(res, 503, { error: "Service débrideur indisponible." });
      const body = await this._readJsonBody(req);
      const added = await this.debridService.addMagnet(body.magnet);
      this.stateStore.recordEvent({
        type: "debrid",
        title: `Magnet ajouté au Cloud Debrid : ${added.name}`,
        details: added.ready ? "Instantané (en cache)" : `Statut : ${added.status}`,
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true, item: added });
    }

    if (pathname === "/api/debrid/play" && method === "POST") {
      if (!this.debridService) return this._sendJson(res, 503, { error: "Service débrideur indisponible." });
      const body = await this._readJsonBody(req);
      const voiceTarget = await this._resolvePanelVoiceTarget(body.guildId, body.channelId);
      if (voiceTarget.error) {
        return this._sendJson(res, voiceTarget.statusCode, { error: voiceTarget.error });
      }
      const playable = await this.debridService.resolvePlayableStream({
        torrentId: body.torrentId || "",
        fileId: body.fileId ?? "",
        linkUrl: body.linkUrl || "",
        title: body.title || "",
      });
      await this.streamManager.startChannel(voiceTarget.target, playable, { autoResume: true });
      this.stateStore.recordEvent({
        type: "debrid",
        title: `Lecture Cloud Debrid : ${playable.name}`,
        details: `${voiceTarget.target.guild.name} · ${voiceTarget.target.channel.name}`,
        source: "panel",
      });
      return this._sendJson(res, 200, {
        ok: true,
        status: this._enrichStatus(this.streamManager.getStatus()),
      });
    }

    if (pathname.startsWith("/api/debrid/cloud/") && method === "DELETE") {
      if (!this.debridService) return this._sendJson(res, 503, { error: "Service débrideur indisponible." });
      const id = safeDecodeUriComponent(pathname.slice("/api/debrid/cloud/".length));
      await this.debridService.deleteCloudItem(id);
      return this._sendJson(res, 200, { ok: true });
    }
  return false;
}

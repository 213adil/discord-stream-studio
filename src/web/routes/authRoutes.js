/**
 * Routes publiques (PWA manifest, auth login/logout/me, barrière /api/*)
 * et routes protégées SSE + réglages d'authentification.
 */

export async function handlePublicAuthRoutes({ req, res, pathname, method }) {
    // --- MANIFEST PWA MOBILE (PUBLIC) ---
    if (pathname === "/manifest.webmanifest" && method === "GET") {
      const manifest = {
        name: "IPTV · Télécommande Discord",
        short_name: "IPTV Panel",
        start_url: "/",
        display: "standalone",
        background_color: "#07070b",
        theme_color: "#07070b",
        orientation: "portrait",
      };
      res.writeHead(200, {
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(manifest));
      return;
    }

    // --- ROUTES D'AUTHENTIFICATION PUBLIQUES ---
    if (pathname === "/api/auth/me" && method === "GET") {
      const enabled = Boolean(this.authService?.isEnabled());
      const authenticated = enabled ? Boolean(this.authService?.isRequestAuthenticated(req)) : true;
      const info = this.authService?.getPublicInfo() || { enabled: false, username: "admin", hasPassword: false };
      return this._sendJson(res, 200, {
        enabled,
        authenticated,
        username: authenticated ? info.username : "",
      });
    }

    if (pathname === "/api/auth/login" && method === "POST") {
      if (!this.authService || !this.authService.isEnabled()) {
        return this._sendJson(res, 200, { ok: true, authenticated: true });
      }
      const ip = this.authService.getClientIp(req);
      const limit = this.authService.checkRateLimit(ip);
      if (limit.blocked) {
        return this._sendJson(res, 429, {
          error: `Trop de tentatives échouées. Réessayez dans ${Math.ceil(limit.retryAfterSec / 60)} min.`,
        });
      }

      const body = await this._readJsonBody(req);
      const ok = this.authService.verifyPassword(body.username, body.password);
      if (!ok) {
        this.authService.recordFailedAttempt(ip);
        return this._sendJson(res, 401, { error: "Identifiant ou mot de passe incorrect." });
      }

      this.authService.clearFailedAttempts(ip);
      const info = this.authService.getPublicInfo();
      const cookieHeader = this.authService.createSessionCookieHeader(info.username, req);
      this.stateStore.recordEvent({
        type: "auth",
        title: `Connexion au panel (${info.username})`,
        details: `IP : ${ip}`,
        source: "panel",
      });
      return this._sendJson(
        res,
        200,
        { ok: true, authenticated: true, username: info.username },
        { "Set-Cookie": cookieHeader }
      );
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      const clearCookie = this.authService?.clearSessionCookieHeader() || "";
      return this._sendJson(
        res,
        200,
        { ok: true },
        clearCookie ? { "Set-Cookie": clearCookie } : {}
      );
    }

    // --- BARRIÈRE D'AUTHENTIFICATION SUR TOUTES LES ROUTES /api/* ---
    if (pathname.startsWith("/api/") && this.authService && !this.authService.isRequestAuthenticated(req)) {
      return this._sendJson(res, 401, {
        error: "Authentification requise.",
        authRequired: true,
      });
    }
  return false;
}

export async function handleProtectedAuthRoutes({ req, res, pathname, method }) {
    // --- API REST & SSE (PROTÉGÉES) ---
    if (pathname === "/api/events/stream" && method === "GET") {
      return this._handleSse(req, res);
    }

    if (pathname === "/api/auth/settings" && method === "POST") {
      if (!this.authService) {
        return this._sendJson(res, 503, { error: "Service d'authentification indisponible." });
      }
      const body = await this._readJsonBody(req);
      const info = this.authService.setCredentials({
        enabled: Boolean(body.enabled),
        username: body.username,
        password: body.password,
      });
      this.stateStore.recordEvent({
        type: "auth",
        title: info.enabled
          ? `Protection du panel activée (${info.username})`
          : "Protection du panel désactivée",
        source: "panel",
      });
      // Émet immédiatement un nouveau cookie valide pour ne pas déconnecter la session courante
      const extraHeaders = info.enabled
        ? { "Set-Cookie": this.authService.createSessionCookieHeader(info.username, req) }
        : { "Set-Cookie": this.authService.clearSessionCookieHeader() };
      return this._sendJson(res, 200, { ok: true, auth: info }, extraHeaders);
    }

    if (pathname === "/api/auth/revoke" && method === "POST") {
      if (!this.authService) {
        return this._sendJson(res, 503, { error: "Service d'authentification indisponible." });
      }
      this.authService.revokeAllSessions();
      const info = this.authService.getPublicInfo();
      // Ferme aussi les clients SSE existants pour forcer la reconnexion authentifiée
      for (const clientRes of this.sseClients) {
        try {
          clientRes.end();
        } catch {
          // ignore
        }
      }
      this.sseClients.clear();
      const extraHeaders = info.enabled
        ? { "Set-Cookie": this.authService.createSessionCookieHeader(info.username, req) }
        : {};
      this.stateStore.recordEvent({
        type: "auth",
        title: "Toutes les autres sessions web ont été révoquées",
        source: "panel",
      });
      return this._sendJson(res, 200, { ok: true }, extraHeaders);
    }
  return false;
}

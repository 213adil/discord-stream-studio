import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/services/stateStore.js";
import { AuthService } from "../src/services/authService.js";

const MOCK_APP_CONFIG = {
  discord: { prefix: "!", ownerId: "123456789012345678" },
};

describe("AuthService", () => {
  let tmpDir;
  let stateStore;
  let authService;
  let prevUser;
  let prevPass;

  beforeEach(() => {
    prevUser = process.env.WEB_AUTH_USER;
    prevPass = process.env.WEB_AUTH_PASS;
    delete process.env.WEB_AUTH_USER;
    delete process.env.WEB_AUTH_PASS;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iptv-auth-test-"));
    stateStore = new StateStore(MOCK_APP_CONFIG, {
      stateFile: path.join(tmpDir, "panel-state.json"),
    });
    authService = new AuthService({ stateStore, config: MOCK_APP_CONFIG });
  });

  afterEach(() => {
    if (prevUser !== undefined) process.env.WEB_AUTH_USER = prevUser;
    if (prevPass !== undefined) process.env.WEB_AUTH_PASS = prevPass;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("autorise les requêtes quand l'authentification est désactivée", () => {
    assert.equal(authService.isEnabled(), false);
    assert.equal(authService.isRequestAuthenticated({ headers: {} }), true);
  });

  it("valide le mot de passe scrypt, signe un cookie HMAC et révoque les sessions au changement", () => {
    authService.setCredentials({ enabled: true, username: "Adil", password: "mon-super-password" });
    assert.equal(authService.isEnabled(), true);
    assert.equal(authService.verifyPassword("adil", "mon-super-password"), true);
    assert.equal(authService.verifyPassword("adil", "mauvais-mdp"), false);
    assert.equal(authService.verifyPassword("autre", "mon-super-password"), false);

    const setCookie = authService.createSessionCookieHeader("Adil", { headers: {} });
    const cookiePair = setCookie.split(";")[0];

    assert.equal(authService.isRequestAuthenticated({ headers: {} }), false);
    assert.equal(authService.isRequestAuthenticated({ headers: { cookie: cookiePair } }), true);
    assert.equal(
      authService.isRequestAuthenticated({ headers: { cookie: `${cookiePair}tampered` } }),
      false
    );

    // Le changement de mot de passe doit révoquer le cookie précédent
    authService.setCredentials({ enabled: true, username: "Adil", password: "nouveau-password" });
    assert.equal(authService.isRequestAuthenticated({ headers: { cookie: cookiePair } }), false);
  });

  it("bloque une IP après 6 tentatives échouées (anti-bruteforce)", () => {
    const ip = "192.168.1.42";
    for (let i = 0; i < 5; i++) {
      authService.recordFailedAttempt(ip);
      assert.equal(authService.checkRateLimit(ip).blocked, false);
    }
    authService.recordFailedAttempt(ip);
    const status = authService.checkRateLimit(ip);
    assert.equal(status.blocked, true);
    assert.ok(status.retryAfterSec > 0);

    authService.clearFailedAttempts(ip);
    assert.equal(authService.checkRateLimit(ip).blocked, false);
  });

  it("ignore X-Forwarded-For usurpé sur connexion directe et tolère les cookies malformés", () => {
    // Connexion directe LAN/WAN : X-Forwarded-For doit être ignoré (anti-bypass rate-limit)
    const directReq = {
      socket: { remoteAddress: "203.0.113.10" },
      headers: { "x-forwarded-for": "1.2.3.4" },
    };
    assert.equal(authService.getClientIp(directReq), "203.0.113.10");

    // Reverse proxy local (Nginx/Caddy sur 127.0.0.1 / ::1) : X-Forwarded-For autorisé
    const proxyReq = {
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "198.51.100.22, 127.0.0.1" },
    };
    assert.equal(authService.getClientIp(proxyReq), "198.51.100.22");

    // Cookie malformé (%E0%A4%A) : ne doit pas lever d'exception 500
    authService.setCredentials({ enabled: true, username: "admin", password: "secret-password" });
    assert.equal(
      authService.isRequestAuthenticated({ headers: { cookie: "iptv_panel_session=%E0%A4%A" } }),
      false
    );
  });
});

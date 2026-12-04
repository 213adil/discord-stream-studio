import crypto from "node:crypto";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("Auth");

const COOKIE_NAME = "iptv_panel_session";
const DUMMY_SALT_HEX = "0123456789abcdef0123456789abcdef";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 jours
const MAX_FAILED_ATTEMPTS = 6;
const LOCKOUT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Service d'authentification Utilisateur / Mot de passe pour le panel web.
 * - Hachage scrypt + sel aléatoire 16 octets (zéro dépendance externe)
 * - Cookie de session signé HMAC-SHA256 (HttpOnly, SameSite=Lax)
 * - Protection anti-bruteforce par adresse IP
 * - Supporte l'initialisation via .env (WEB_AUTH_USER / WEB_AUTH_PASS) ou via Paramètres
 */
export class AuthService {
  /**
   * @param {{ stateStore: import("./stateStore.js").StateStore, config: any }} deps
   */
  constructor({ stateStore, config }) {
    this.stateStore = stateStore;
    this.config = config;
    /** @type {Map<string, { count: number, lockedUntil: number, firstAt: number }>} */
    this._attempts = new Map();

    this._initFromEnvIfNeeded();
  }

  _initFromEnvIfNeeded() {
    const auth = this.stateStore.getAuthConfig();
    if (!auth.sessionSecret) {
      this.stateStore.updateAuthConfig({
        sessionSecret: crypto.randomBytes(32).toString("hex"),
      });
    }

    const envUser = (process.env.WEB_AUTH_USER || "").trim();
    const envPass = (process.env.WEB_AUTH_PASS || "").trim();
    if (envUser && envPass && !auth.passwordHash) {
      this.setCredentials({ enabled: true, username: envUser, password: envPass });
      logger.info(`Authentification web pré-configurée via .env (utilisateur: "${envUser}").`);
    }
  }

  isEnabled() {
    const auth = this.stateStore.getAuthConfig();
    return Boolean(auth.enabled && auth.username && auth.passwordHash && auth.passwordSalt);
  }

  getPublicInfo() {
    const auth = this.stateStore.getAuthConfig();
    return {
      enabled: this.isEnabled(),
      username: auth.username || "admin",
      hasPassword: Boolean(auth.passwordHash),
    };
  }

  _hashPassword(password, saltHex) {
    return crypto.scryptSync(String(password), Buffer.from(saltHex, "hex"), 64).toString("hex");
  }

  verifyPassword(username, password) {
    const auth = this.stateStore.getAuthConfig();
    if (!auth.enabled || !auth.passwordHash || !auth.passwordSalt) return false;

    const cleanUser = String(username || "").trim().toLowerCase();
    const expectedUser = String(auth.username || "").trim().toLowerCase();
    const userMatch = cleanUser === expectedUser;

    // Exécute toujours scryptSync (même si l'identifiant est faux) pour éliminer tout canal auxiliaire de timing
    const candidateHex = this._hashPassword(password, userMatch ? auth.passwordSalt : DUMMY_SALT_HEX);
    const a = Buffer.from(candidateHex, "hex");
    const b = Buffer.from(auth.passwordHash, "hex");
    if (a.length !== b.length) return false;
    const hashMatch = crypto.timingSafeEqual(a, b);
    return userMatch && hashMatch;
  }

  setCredentials({ enabled, username, password, rotateSecret = false }) {
    const current = this.stateStore.getAuthConfig();
    const cleanUser = String(username ?? current.username ?? "admin").trim().slice(0, 40);

    if (enabled && !cleanUser) {
      throw new Error("Un nom d'utilisateur est requis pour activer la protection.");
    }

    const patch = {
      enabled: Boolean(enabled),
      username: cleanUser || "admin",
    };

    if (password && String(password).length > 0) {
      const cleanPass = String(password);
      if (cleanPass.length < 8) {
        throw new Error("Le mot de passe doit contenir au moins 8 caractères.");
      }
      const salt = crypto.randomBytes(16).toString("hex");
      patch.passwordSalt = salt;
      patch.passwordHash = this._hashPassword(cleanPass, salt);
      // Révoque les anciennes sessions lors d'un changement de mot de passe
      patch.sessionSecret = crypto.randomBytes(32).toString("hex");
    } else if (enabled && !current.passwordHash) {
      throw new Error("Veuillez saisir un mot de passe (min. 8 caractères) pour activer la protection.");
    } else if (rotateSecret || !current.sessionSecret) {
      patch.sessionSecret = crypto.randomBytes(32).toString("hex");
    }

    this.stateStore.updateAuthConfig(patch);
    this._attempts.clear();
    return this.getPublicInfo();
  }

  revokeAllSessions() {
    this.stateStore.updateAuthConfig({
      sessionSecret: crypto.randomBytes(32).toString("hex"),
    });
  }

  // --- Cookies de session signés HMAC-SHA256 ---

  _signToken(payloadObj) {
    const secret = this.stateStore.getAuthConfig().sessionSecret;
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
    return `${payloadB64}.${sig}`;
  }

  _verifyToken(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return null;
    const [payloadB64, sig] = token.split(".");
    if (!payloadB64 || !sig) return null;

    const secret = this.stateStore.getAuthConfig().sessionSecret;
    if (!secret) return null;

    const expectedSig = crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

    try {
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
      if (!payload || !payload.exp || Date.now() > payload.exp) return null;
      return payload;
    } catch {
      return null;
    }
  }

  _parseCookies(req) {
    const header = req.headers?.cookie || "";
    const out = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (!k) continue;
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
    return out;
  }

  isRequestAuthenticated(req) {
    if (!this.isEnabled()) return true;
    const cookies = this._parseCookies(req);
    const token = cookies[COOKIE_NAME];
    const payload = this._verifyToken(token);
    if (!payload) return false;
    const auth = this.stateStore.getAuthConfig();
    return String(payload.u || "").toLowerCase() === String(auth.username || "").toLowerCase();
  }

  createSessionCookieHeader(username, req) {
    const token = this._signToken({
      u: username,
      iat: Date.now(),
      exp: Date.now() + SESSION_TTL_MS,
    });
    const remote = String(req?.socket?.remoteAddress || "").trim();
    const isLoopbackProxy =
      remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const isHttps =
      Boolean(req?.socket?.encrypted) ||
      (isLoopbackProxy && req?.headers?.["x-forwarded-proto"] === "https");
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps ? "; Secure" : ""}`;
  }

  clearSessionCookieHeader() {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  // --- Protection anti-bruteforce ---

  getClientIp(req) {
    const remote = String(req?.socket?.remoteAddress || "").trim();
    const isLoopbackProxy =
      remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    // Ne faire confiance à X-Forwarded-For que derrière un reverse proxy local (Nginx/Caddy sur loopback)
    // afin d'empêcher tout contournement de l'anti-bruteforce par usurpation d'en-tête sur LAN/VPS.
    if (isLoopbackProxy) {
      const xff = req?.headers?.["x-forwarded-for"];
      if (typeof xff === "string" && xff.trim()) {
        return xff.split(",")[0].trim();
      }
    }
    return remote || "unknown";
  }

  checkRateLimit(ip) {
    const rec = this._attempts.get(ip);
    if (!rec) return { blocked: false, retryAfterSec: 0 };

    const now = Date.now();
    if (rec.lockedUntil && now < rec.lockedUntil) {
      return { blocked: true, retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000) };
    }
    if (now - rec.firstAt > LOCKOUT_WINDOW_MS) {
      this._attempts.delete(ip);
      return { blocked: false, retryAfterSec: 0 };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  recordFailedAttempt(ip) {
    const now = Date.now();
    // Nettoyage préventif contre les attaques par pulvérisation d'IP
    if (this._attempts.size > 1000) {
      for (const [k, v] of this._attempts.entries()) {
        if ((!v.lockedUntil || now >= v.lockedUntil) && now - v.firstAt > LOCKOUT_WINDOW_MS) {
          this._attempts.delete(k);
        }
      }
    }
    let rec = this._attempts.get(ip);
    if (!rec || now - rec.firstAt > LOCKOUT_WINDOW_MS) {
      rec = { count: 0, lockedUntil: 0, firstAt: now };
    }
    rec.count += 1;
    if (rec.count >= MAX_FAILED_ATTEMPTS) {
      rec.lockedUntil = now + LOCKOUT_WINDOW_MS;
      logger.warn(`IP ${ip} bloquée 10 min après ${rec.count} tentatives de connexion échouées.`);
    }
    this._attempts.set(ip, rec);
  }

  clearFailedAttempts(ip) {
    this._attempts.delete(ip);
  }
}

import EventEmitter from "node:events";

/**
 * Logger structuré avec :
 * - masquage automatique des identifiants sensibles (tokens Discord, mots de passe IPTV)
 * - buffer circulaire en mémoire + diffusion temps réel pour l'onglet Journal du panel web
 */

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const MAX_LOG_HISTORY = 400;
const logEmitter = new EventEmitter();
logEmitter.setMaxListeners(50);

/** @type {Array<{ id: number, timestamp: string, level: string, scope: string, message: string, line: string }>} */
const logHistory = [];
let nextLogId = 1;
let currentLevel = LEVELS.info;

/**
 * Définit le niveau de verbosité du logger.
 * @param {string} level
 */
export function setLogLevel(level) {
  const normalized = String(level || "info").toLowerCase();
  if (LEVELS[normalized] !== undefined) {
    currentLevel = LEVELS[normalized];
  }
}

/**
 * Retourne l'historique récent des logs pour le panel web.
 */
export function getRecentLogs(limit = 200) {
  return logHistory.slice(-limit);
}

/**
 * Efface le buffer de logs en mémoire (depuis le panel).
 */
export function clearRecentLogs() {
  logHistory.length = 0;
}

/**
 * S'abonne en temps réel aux nouvelles entrées de log.
 * @param {(entry: any) => void} listener
 * @returns {() => void}
 */
export function subscribeLogs(listener) {
  logEmitter.on("log", listener);
  return () => logEmitter.off("log", listener);
}

/**
 * Masque les identifiants dans une URL IPTV (Xtream / M3U / Basic Auth)
 * pour éviter toute fuite dans les logs console ou Discord.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeSecrets(text) {
  if (!text) return "";
  return String(text)
    .replace(/(https?:\/\/)([^:/@\s]+):([^/@\s]+)@/gi, "$1***:***@")
    .replace(/([?&](?:username|password|pass|token|key|api_?key|auth)=)([^&\s]+)/gi, "$1***")
    .replace(/(\/(?:live|movie|series)\/)([^/\s]+)\/([^/\s]+)\//gi, "$1***/***/")
    .replace(/\b(?:M[A-Za-z0-9_-]{20,}|N[A-Za-z0-9_-]{20,}|O[A-Za-z0-9_-]{20,})\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{25,}\b/g, "***DISCORD_TOKEN***")
    .replace(/(Authorization:\s*(?:Bearer|OAuth|Basic)\s+)[^\r\n\s,;]+/gi, "$1***")
    .replace(/(Cookie:\s*)[^\r\n]+/gi, "$1***");
}

function formatTimestamp() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function log(levelName, scope, message, meta) {
  if (LEVELS[levelName] < currentLevel) return;

  const timestamp = formatTimestamp();
  const prefix = `[${timestamp}] [${levelName.toUpperCase().padEnd(5)}] [${scope}]`;
  const cleanMessage = sanitizeSecrets(message);

  let fullMessage = cleanMessage;
  if (meta !== undefined) {
    const serialized =
      meta instanceof Error
        ? `${meta.message}${meta.stack ? `\n${meta.stack}` : ""}`
        : typeof meta === "string"
          ? meta
          : JSON.stringify(meta);
    fullMessage += ` | ${sanitizeSecrets(serialized)}`;
  }

  const line = `${prefix} ${fullMessage}`;
  const entry = {
    id: nextLogId++,
    timestamp,
    level: levelName,
    scope,
    message: fullMessage,
    line,
  };

  logHistory.push(entry);
  if (logHistory.length > MAX_LOG_HISTORY) {
    logHistory.shift();
  }
  logEmitter.emit("log", entry);

  if (levelName === "error") {
    console.error(line);
  } else if (levelName === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(scope) {
  return {
    debug: (msg, meta) => log("debug", scope, msg, meta),
    info: (msg, meta) => log("info", scope, msg, meta),
    warn: (msg, meta) => log("warn", scope, msg, meta),
    error: (msg, meta) => log("error", scope, msg, meta),
  };
}

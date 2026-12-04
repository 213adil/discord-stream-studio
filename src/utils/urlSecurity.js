import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

function ipv4ToInt(ip) {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Vérifie si une adresse IP (IPv4 ou IPv6) pointe vers loopback, link-local,
 * métadonnées cloud (169.254.169.254) ou (si !allowPrivateLan) un réseau privé RFC1918.
 */
export function isBlockedIp(rawIp, { allowPrivateLan = false } = {}) {
  let ip = String(rawIp || "").trim().toLowerCase();
  if (!ip) return true;

  // Retire l'éventuel scope ID IPv6 (%eth0)
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Dépaquette les IPv6 mappées IPv4 (::ffff:127.0.0.1 ou ::ffff:7f00:1)
  if (ip.startsWith("::ffff:")) {
    const rest = ip.slice(7);
    if (net.isIPv4(rest)) {
      ip = rest;
    } else if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(rest)) {
      const [hi, lo] = rest.split(":").map((h) => Number.parseInt(h, 16));
      ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }

  if (net.isIPv4(ip)) {
    const num = ipv4ToInt(ip);
    if (num === null) return true;
    const first = (num >>> 24) & 255;
    const second = (num >>> 16) & 255;

    // Toujours bloqué : 0.0.0.0/8, 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local / cloud metadata), multicast/réservé >=224
    if (first === 0 || first === 127 || (first === 169 && second === 254) || first >= 224) {
      return true;
    }
    if (!allowPrivateLan) {
      // RFC1918 (10/8, 172.16/12, 192.168/16) + CGNAT (100.64/10)
      if (
        first === 10 ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168) ||
        (first === 100 && second >= 64 && second <= 127)
      ) {
        return true;
      }
    }
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    // Link-local fe80::/10, multicast ff00::/8, AWS EC2 metadata fd00:ec2::254
    if (/^fe[89ab][0-9a-f]:/i.test(ip) || ip.startsWith("ff") || ip.startsWith("fd00:ec2:")) {
      return true;
    }
    if (!allowPrivateLan && /^f[cd][0-9a-f]{2}:/i.test(ip)) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * Valide une URL sortante contre les attaques SSRF (schémas dangereux, localhost,
 * encodages d'IP alternatifs, métadonnées cloud 169.254.169.254 et optionnellement LAN privé).
 */
export async function assertSafeOutboundUrl(
  rawUrl,
  { allowPrivateLan = false, allowedProtocols = ["http:", "https:"], resolveDns = true } = {}
) {
  const clean = String(rawUrl || "").trim();
  if (!clean || /[\0\r\n]/.test(clean)) {
    throw Object.assign(new Error("URL invalide."), { statusCode: 400 });
  }

  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw Object.assign(new Error("URL mal formée."), { statusCode: 400 });
  }

  if (!allowedProtocols.includes(parsed.protocol.toLowerCase())) {
    throw Object.assign(new Error(`Protocole non autorisé (${parsed.protocol}).`), { statusCode: 400 });
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".internal")) {
    throw Object.assign(new Error("Hôte cible interdit (protection SSRF)."), { statusCode: 400 });
  }

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname, { allowPrivateLan })) {
      throw Object.assign(new Error("Adresse IP cible interdite (protection SSRF)."), { statusCode: 400 });
    }
    return parsed.toString();
  }

  if (resolveDns) {
    let records;
    try {
      records = await dns.lookup(hostname, { all: true });
    } catch {
      // Laisse le client HTTP renvoyer l'erreur réseau si le domaine est temporairement injoignable
      return parsed.toString();
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address, { allowPrivateLan })) {
        throw Object.assign(new Error("L'hôte résout vers une adresse interne interdite (protection SSRF)."), {
          statusCode: 400,
        });
      }
    }
  }

  return parsed.toString();
}

/**
 * Détecte si une URL contient des identifiants embarqués (Basic Auth, Xtream /live/u/p/, query secrets).
 */
export function hasEmbeddedCredentials(rawUrl) {
  const s = String(rawUrl || "");
  if (!s) return false;
  if (/^https?:\/\/[^:/@\s]+:[^/@\s]+@/i.test(s)) return true;
  if (/\/(?:live|movie|series)\/[^/\s]+\/[^/\s]+\//i.test(s)) return true;
  if (/[?&](?:username|password|pass|token|key|api_?key|auth)=/i.test(s)) return true;
  return false;
}

/**
 * Décode un segment d'URL en renvoyant une erreur HTTP 400 propre si mal encodé.
 */
export function safeDecodeUriComponent(raw) {
  try {
    const decoded = decodeURIComponent(String(raw ?? ""));
    if (decoded.includes("\0")) {
      throw Object.assign(new Error("Paramètre d'URL invalide."), { statusCode: 400 });
    }
    return decoded;
  } catch (err) {
    if (err?.statusCode === 400) throw err;
    throw Object.assign(new Error("Paramètre d'URL mal encodé."), { statusCode: 400 });
  }
}

/**
 * Utilitaires pour détecter automatiquement le salon vocal du propriétaire (OWNER_ID)
 * et formater les métriques de statut.
 */

/**
 * Recherche le salon vocal dans lequel OWNER_ID est actuellement connecté.
 * 1) Vérifie d'abord le serveur d'où vient la commande (si applicable).
 * 2) Sinon, parcourt tous les serveurs partagés avec le compte de stream
 *    (permet même d'envoyer les commandes en MP ou depuis un autre serveur).
 *
 * @param {import("@lng2004/discord.js-selfbot-v13").Client} client
 * @param {string} ownerId
 * @param {import("@lng2004/discord.js-selfbot-v13").Guild | null} [preferredGuild]
 * @returns {Promise<{ guild: any, channel: any } | null>}
 */
export async function findOwnerVoiceChannel(client, ownerId, preferredGuild = null) {
  // 1. Priorité au serveur courant
  if (preferredGuild) {
    const found = await checkGuildForOwnerVoice(preferredGuild, ownerId);
    if (found) return found;
  }

  // 2. Recherche sur tous les serveurs en cache
  for (const guild of client.guilds.cache.values()) {
    if (preferredGuild && guild.id === preferredGuild.id) continue;
    const found = await checkGuildForOwnerVoice(guild, ownerId);
    if (found) return found;
  }

  return null;
}

/**
 * Vérifie si ownerId est dans un salon vocal sur un serveur précis.
 */
async function checkGuildForOwnerVoice(guild, ownerId) {
  try {
    // Vérification rapide dans le cache voiceStates
    const cachedVoiceState = guild.voiceStates?.cache?.get(ownerId);
    if (cachedVoiceState?.channelId) {
      const channel =
        cachedVoiceState.channel ||
        guild.channels.cache.get(cachedVoiceState.channelId) ||
        (await guild.channels.fetch(cachedVoiceState.channelId).catch(() => null));
      if (channel) {
        return { guild, channel };
      }
    }

    // Fallback via le membre (cache puis fetch si absent)
    let member = guild.members.cache.get(ownerId);
    if (!member) {
      member = await guild.members.fetch(ownerId).catch(() => null);
    }

    if (member?.voice?.channel) {
      return { guild, channel: member.voice.channel };
    }
  } catch {
    // Ignore les erreurs d'accès sur des serveurs inaccessibles
  }
  return null;
}

/**
 * Vérifie que le compte de stream possède les permissions requises
 * pour rejoindre le salon vocal et partager son écran (Go Live).
 *
 * @param {any} voiceChannel
 * @param {any} clientUser
 * @returns {{ ok: boolean, missing: string[] }}
 */
export function checkVoicePermissions(voiceChannel, clientUser) {
  if (!voiceChannel?.permissionsFor || !clientUser) {
    return { ok: true, missing: [] };
  }

  const perms = voiceChannel.permissionsFor(clientUser);
  if (!perms) return { ok: true, missing: [] };

  const required = ["VIEW_CHANNEL", "CONNECT", "SPEAK", "STREAM"];
  const missing = required.filter((perm) => {
    try {
      return !perms.has(perm);
    } catch {
      return false;
    }
  });

  return { ok: missing.length === 0, missing };
}

/**
 * Liste tous les salons vocaux accessibles par le compte de stream sur ses serveurs Discord.
 * Utilisé par le sélecteur "Salon vocal" du panel web.
 *
 * @param {import("@lng2004/discord.js-selfbot-v13").Client} client
 * @returns {Array<{ guildId: string, guildName: string, channelId: string, channelName: string, memberCount: number }>}
 */
export function listAllVoiceChannels(client) {
  const results = [];
  if (!client?.guilds?.cache) return results;

  for (const guild of client.guilds.cache.values()) {
    const channels = [...guild.channels.cache.values()]
      .filter((ch) => ch && (ch.type === "GUILD_VOICE" || ch.type === "GUILD_STAGE_VOICE"))
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));

    for (const ch of channels) {
      const perms = checkVoicePermissions(ch, client.user);
      if (!perms.ok) continue;
      results.push({
        guildId: guild.id,
        guildName: guild.name,
        channelId: ch.id,
        channelName: ch.name,
        memberCount: ch.members?.size ?? 0,
      });
    }
  }

  return results;
}

/**
 * Récupère un salon vocal précis par guildId + channelId.
 */
export async function resolveVoiceTarget(client, guildId, channelId) {
  const guild =
    client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
  if (!guild) return null;

  const channel =
    guild.channels.cache.get(channelId) || (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel) return null;

  return { guild, channel };
}

/**
 * Formate une durée en millisecondes en HH:MM:SS.
 * @param {number} ms
 * @returns {string}
 */
export function formatUptime(ms) {
  if (!ms || ms < 0) return "00:00:00";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [hours, minutes, seconds].map((v) => String(v).padStart(2, "0")).join(":");
}

/**
 * Formate la consommation mémoire RSS du processus Node.js en Mo.
 * @returns {string}
 */
export function formatMemoryUsage() {
  const { rss, heapUsed } = process.memoryUsage();
  const rssMb = (rss / 1024 / 1024).toFixed(1);
  const heapMb = (heapUsed / 1024 / 1024).toFixed(1);
  return `${rssMb} Mo RSS (${heapMb} Mo Heap)`;
}

/**
 * Découpe un texte long pour respecter la limite Discord de 2000 caractères.
 * @param {string} text
 * @param {number} [maxLength=1900]
 * @returns {string[]}
 */
export function splitDiscordMessage(text, maxLength = 1900) {
  if (text.length <= maxLength) return [text];

  const chunks = [];
  const lines = text.split("\n");
  let current = "";

  for (const line of lines) {
    if ((current + "\n" + line).length > maxLength) {
      if (current) chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

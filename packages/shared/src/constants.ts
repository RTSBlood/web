/** Version commune au serveur, à l'interface et à l'extension. */
export const APP_VERSION = '2.0.0';

export const MIB = 1024 * 1024;

/** API Discord versionnée : en v10, `retry_after` est exprimé en secondes. */
export const DISCORD_API_BASE = 'https://discord.com/api/v10';

/** Seuls hôtes depuis lesquels des pièces jointes peuvent être téléchargées. */
export const DISCORD_CDN_HOSTS: readonly string[] = ['cdn.discordapp.com', 'media.discordapp.net'];

/** Taille par défaut d'un morceau : sous la limite d'un serveur Discord non boosté. */
export const DEFAULT_CHUNK_SIZE = 8 * MIB;
/** En dessous, réduire encore la taille n'a plus de sens : l'erreur vient d'ailleurs. */
export const MIN_CHUNK_SIZE = 1 * MIB;
/** Plafond d'un webhook sur un serveur boosté au niveau 3. */
export const MAX_CHUNK_SIZE = 100 * MIB;

export const MAX_NAME_LENGTH = 255;

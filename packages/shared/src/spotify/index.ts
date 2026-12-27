/**
 * Spotify's catalogue, as much of it as more than one runtime needs.
 *
 * Search, and reading a playlist's songs for import and sync. The bot's URL
 * resolution and per-user OAuth stay with the bot.
 */
export * from './search.js';
export * from './response.js';
export * from './errors.js';
export * from './variants.js';
export * from './retry.js';
export * from './read-songs.js';

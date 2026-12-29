'use strict';
// Every setting the API reads, in one place (the names and defaults are the account standard's, docs/ACCOUNTS.md).
const env = process.env;
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

const SERVICE_KEY = env.HUB_SERVICE_KEY ?? 'gallery';
const HUB_DB_NAME = env.HUB_DB_NAME || 'ghost_hub';

// Links in emails are absolute and never built from the request's Host. A bad PUBLIC_URL stops the server rather than email broken links.
const PUBLIC_URL = (env.PUBLIC_URL || 'https://ghost-server.nz/gallery').trim();
if (!/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(PUBLIC_URL) || PUBLIC_URL.endsWith('/')) {
  console.error('PUBLIC_URL must be an https:// or http:// address with no trailing slash, e.g. https://ghost-server.nz/gallery; it is: ' + JSON.stringify(PUBLIC_URL));
  process.exit(1);
}

module.exports = {
  NAME: 'Ghost-Gallery',
  VERSION: '0.2.1',
  PORT: num(env.PORT, 8080),
  DATA_DIR: env.DATA_DIR || '/data',
  SERVICE_KEY,
  COOKIE: env.SERVICE_COOKIE || 'ghost_' + (SERVICE_KEY || 'gallery'),
  // the hub's API on ghost-net (older installs set HUB_VALIDATE_URL to the validate address: its base is the same)
  HUB_API_URL: env.HUB_API_URL || (env.HUB_VALIDATE_URL ? env.HUB_VALIDATE_URL.replace(/\?.*$/, '') : 'http://ghost-hub/php/ghost-hub/ghost_hub_api.php'),
  HUB_DB_NAME,
  HUB_VIEW: `${HUB_DB_NAME}.ghost_${SERVICE_KEY || 'gallery'}_users`,
  HUB_REVALIDATE_MS: Math.min(60, Math.max(1, num(env.HUB_REVALIDATE_SECONDS, 60))) * 1000,
  HUB_KEY_FILE: env.HUB_KEY_FILE || '',
  TOKEN_TTL_DAYS: num(env.TOKEN_TTL_DAYS, 365),
  SIGNIN_SWEEP_MS: Math.max(200, num(env.SIGNIN_SWEEP_MS, 3600e3)),   // how often old sign-ins are forgotten (tests make it short)
  CREATE_PER_IP: num(env.CREATE_PER_IP, 20),
  FORGOT_PER_IP: num(env.FORGOT_PER_IP, 5),
  EMAIL_PER_ACCOUNT: num(env.EMAIL_PER_ACCOUNT, 5),
  RESETS_PER_ACCOUNT: 3,
  FAIL_PER_NAME: num(env.FAIL_PER_NAME, 10),           // failed password checks per name, per 15 minutes
  FAIL_PER_IP: num(env.FAIL_PER_IP, 50),               // … per visitor address
  TRIES_PER_MINUTE: num(env.TRIES_PER_MINUTE, 30),     // the broad ceiling: any password check, per address, per minute
  TRUST_PROXY: env.TRUST_PROXY || 'loopback, 10.67.67.0/24',
  MAILER_URL: (env.MAILER_URL || 'http://ghost-mailer:8080').replace(/\/+$/, ''),
  MAILER_KEY_FILE: env.MAILER_KEY_FILE || '',
  PUBLIC_URL,
  CONTACT_EMAIL: env.CONTACT_EMAIL || 'ghost.server.nz@gmail.com',
  DB: {
    host: env.DB_HOST || 'ghost-mysql', port: num(env.DB_PORT, 3306), user: env.DB_USER || 'ghost_gallery',
    database: env.DB_NAME || 'ghost_gallery', passwordFile: env.DB_PASSWORD_FILE || '', socketPath: env.DB_SOCKET || undefined,
  },
};

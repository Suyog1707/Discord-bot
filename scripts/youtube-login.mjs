#!/usr/bin/env node
/**
 * Sign Lavalink in to YouTube and save the refresh token to `.env`.
 *
 *   pnpm run youtube:login          # ANDROID_VR: high-quality audio (Opus)
 *   pnpm run youtube:login --tv     # TV: the low-quality fallback
 *   pnpm run youtube:login --clear  # forget the token (add --tv for the TV one)
 *
 * Run it on the machine Lavalink runs on, while Lavalink is up. It prints a
 * code to enter at google.com/device; use a burner Google account, because
 * YouTube can terminate accounts used this way. The running Lavalink uses the
 * session at once, so nothing is restarted and music keeps playing.
 *
 * `--clear` exists because a saved token that YouTube no longer accepts stops
 * Lavalink from starting at all.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENV_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.env');
const CONTAINER = 'dmp-lavalink';
const WAIT_MS = 15 * 60_000;
const POLL_MS = 3_000;

const tv = process.argv.includes('--tv');
const client = tv
  ? { name: 'TV', path: '/youtube', key: 'YT_OAUTH_REFRESH_TOKEN' }
  : { name: 'VR', path: '/youtube/vr', key: 'YT_OAUTH_VR_REFRESH_TOKEN' };

const readEnv = (key) =>
  readFileSync(ENV_PATH, 'utf8')
    .match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]
    ?.trim()
    .replace(/^(['"])(.*)\1$/, '$2');

/** Set one `KEY=` line, adding it when an older `.env` does not have it. */
function writeEnv(key, value) {
  const source = readFileSync(ENV_PATH, 'utf8');
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  // A function, so a `$` in the token is not read as a replacement pattern.
  const next = pattern.test(source)
    ? source.replace(pattern, () => `${key}=${value}`)
    : `${source.replace(/\n*$/, '\n')}${key}=${value}\n`;
  writeFileSync(ENV_PATH, next);
}

const base = `http://127.0.0.1:${readEnv('LAVALINK_PORT') || '20003'}`;
const headers = {
  Authorization: readEnv('LAVALINK_PASSWORD') || 'youshallnotpass',
  'Content-Type': 'application/json',
};

async function lavalink(path, init = {}) {
  let response;
  try {
    response = await fetch(base + path, { ...init, headers, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new Error(`Lavalink is not reachable at ${base}. Is it running?`, { cause: error });
  }
  if (!response.ok) throw new Error(`Lavalink answered ${response.status} on ${path}`);
  return response.status === 204 ? undefined : response.json();
}

/** The plugin only prints the user code to its log. */
function readCode(since) {
  const log = execFileSync('sh', ['-c', `docker logs --tail=300 ${CONTAINER} 2>&1`], {
    encoding: 'utf8',
  });
  const pattern = new RegExp(
    `^(\\S+).*OAUTH INTEGRATION \\(${client.name}\\).* go to (\\S+) and enter code (\\S+)`,
  );
  return log
    .split('\n')
    .map((line) => pattern.exec(line))
    .filter((match) => match !== null && Date.parse(match[1]) >= since)
    .at(-1);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function login() {
  if (readEnv('YT_OAUTH_ENABLED') !== 'true') {
    throw new Error('Set YT_OAUTH_ENABLED=true in .env and run `pnpm run docker:up` first.');
  }

  // Also drops the session in use, so the token read back below is the new one.
  const since = Date.now() - 1_000;
  await lavalink(client.path, {
    method: 'POST',
    body: JSON.stringify({ refreshToken: null, skipInitialization: false }),
  });

  let code;
  for (let attempt = 0; code === undefined && attempt < 10; attempt += 1) {
    code = readCode(since);
    if (code === undefined) await sleep(1_000);
  }
  if (code === undefined) throw new Error(`No code in \`docker logs ${CONTAINER}\`.`);

  console.log(`\n  1. Open   ${code[2]}`);
  console.log(`  2. Enter  ${code[3]}`);
  console.log('  3. Approve with a burner Google account, not your main one.\n');
  console.log('Waiting for you to approve (up to 15 minutes) ...');

  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const { refreshToken } = await lavalink(client.path);
    if (refreshToken) {
      writeEnv(client.key, refreshToken);
      console.log(`Signed in. Saved ${client.key} to .env; it is already in use.`);
      return;
    }
  }
  throw new Error('Not approved in time. Run this again for a new code.');
}

try {
  if (process.argv.includes('--clear')) {
    writeEnv(client.key, '');
    console.log(`Cleared ${client.key}. Run \`pnpm run docker:up\` to apply it.`);
  } else {
    await login();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

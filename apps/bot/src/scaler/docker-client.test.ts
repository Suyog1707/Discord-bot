import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ContainerNotAllowedError, createDockerClient } from './docker-client.js';

/** A fake Docker Engine on a Unix socket, recording what it was asked. */
let server: Server;
let dir: string;
let socketPath: string;
let calls: string[];
let states: Record<string, boolean>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'docker-fake-'));
  socketPath = join(dir, 'docker.sock');
  calls = [];
  states = { 'dmp-bot-player-4': false, 'dmp-bot-player-5': true };
  server = createServer((req, res) => {
    calls.push(`${req.method ?? ''} ${req.url ?? ''}`);
    const match = /^\/containers\/([^/]+)\/(json|start|stop)/.exec(req.url ?? '');
    const name = decodeURIComponent(match?.[1] ?? '');
    if (match === null || !(name in states)) {
      res.writeHead(404).end('{"message":"No such container"}');
      return;
    }
    const action = match[2];
    if (action === 'json') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ State: { Running: states[name] } }));
      return;
    }
    const want = action === 'start';
    if (states[name] === want) {
      res.writeHead(304).end();
      return;
    }
    states[name] = want;
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterEach(async () => {
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
  rmSync(dir, { recursive: true, force: true });
});

function client(allowed = ['dmp-bot-player-4', 'dmp-bot-player-5', 'dmp-bot-player-6']) {
  return createDockerClient({ socketPath, allowed: new Set(allowed) });
}

describe('createDockerClient', () => {
  it('reads whether a container is running, stopped or missing', async () => {
    const docker = client();
    expect(await docker.status('dmp-bot-player-4')).toBe('stopped');
    expect(await docker.status('dmp-bot-player-5')).toBe('running');
    expect(await docker.status('dmp-bot-player-6')).toBe('missing');
  });

  it('starts and stops, and treats "already so" as success', async () => {
    const docker = client();
    await docker.start('dmp-bot-player-4');
    await docker.start('dmp-bot-player-4');
    await docker.stop('dmp-bot-player-5');
    await docker.stop('dmp-bot-player-5');

    expect(states).toEqual({ 'dmp-bot-player-4': true, 'dmp-bot-player-5': false });
    expect(calls).toContain('POST /containers/dmp-bot-player-5/stop?t=20');
  });

  it('refuses any container that is not on its allow-list, without calling Docker', async () => {
    const docker = client(['dmp-bot-player-4']);
    await expect(docker.stop('dmp-bot-main')).rejects.toBeInstanceOf(ContainerNotAllowedError);
    await expect(docker.start('dmp-postgres')).rejects.toBeInstanceOf(ContainerNotAllowedError);
    await expect(docker.status('dmp-bot-player-5')).rejects.toBeInstanceOf(
      ContainerNotAllowedError,
    );
    expect(calls).toEqual([]);
  });

  it('refuses to be built with anything but managed player names', () => {
    expect(() => client(['dmp-bot-main'])).toThrow(ContainerNotAllowedError);
    expect(() => client(['dmp-lavalink'])).toThrow(ContainerNotAllowedError);
    expect(() => client(['../containers/x'])).toThrow(ContainerNotAllowedError);
  });

  it('surfaces an error Docker reports', async () => {
    const docker = client(['dmp-bot-player-6']);
    await expect(docker.start('dmp-bot-player-6')).rejects.toThrow(/HTTP 404/);
  });
});

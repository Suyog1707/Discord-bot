import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ContainerNotAllowedError,
  ContainerNotOwnedError,
  createDockerClient,
} from './docker-client.js';

/** A fake Docker Engine on a Unix socket, recording what it was asked. */
interface FakeContainer {
  readonly id: string;
  running: boolean;
  readonly labels: Record<string, string>;
}

let server: Server;
let dir: string;
let socketPath: string;
let calls: string[];
let containers: Record<string, FakeContainer>;

function ours(id: string, service: string, running: boolean): FakeContainer {
  return {
    id,
    running,
    labels: {
      'com.docker.compose.project': 'discord-music',
      'com.docker.compose.service': service,
    },
  };
}

/** Running state by name, for assertions. */
function states(): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(containers).map(([name, container]) => [name, container.running]),
  );
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'docker-fake-'));
  socketPath = join(dir, 'docker.sock');
  calls = [];
  containers = {
    'dmp-bot-player-4': ours('aaaaaaaaaaaa4444', 'bot-player-4', false),
    'dmp-bot-player-5': ours('aaaaaaaaaaaa5555', 'bot-player-5', true),
  };
  server = createServer((req, res) => {
    calls.push(`${req.method ?? ''} ${req.url ?? ''}`);
    const match = /^\/containers\/([^/]+)\/(json|start|stop)/.exec(req.url ?? '');
    const key = decodeURIComponent(match?.[1] ?? '');
    // Docker accepts a name or an id.
    const entry = Object.values(containers).find(
      (container) => container.id === key || containers[key] === container,
    );
    if (match === null || entry === undefined) {
      res.writeHead(404).end('{"message":"No such container"}');
      return;
    }
    const action = match[2];
    if (action === 'json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          Id: entry.id,
          State: { Running: entry.running },
          Config: { Labels: entry.labels },
        }),
      );
      return;
    }
    const want = action === 'start';
    if (entry.running === want) {
      res.writeHead(304).end();
      return;
    }
    entry.running = want;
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

    expect(states()).toEqual({ 'dmp-bot-player-4': true, 'dmp-bot-player-5': false });
    // Acted on by the id it checked, not by name.
    expect(calls).toContain('POST /containers/aaaaaaaaaaaa5555/stop?t=20');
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

  it('refuses a container with the right name that another project created', async () => {
    containers['dmp-bot-player-6'] = {
      id: 'bbbbbbbbbbbb6666',
      running: true,
      labels: {
        'com.docker.compose.project': 'company-app',
        'com.docker.compose.service': 'bot-player-6',
      },
    };
    const docker = client();

    await expect(docker.stop('dmp-bot-player-6')).rejects.toBeInstanceOf(ContainerNotOwnedError);
    await expect(docker.status('dmp-bot-player-6')).rejects.toBeInstanceOf(ContainerNotOwnedError);
    expect(containers['dmp-bot-player-6'].running).toBe(true);
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
  });

  it('refuses a container of ours that is a different service under that name', async () => {
    containers['dmp-bot-player-6'] = ours('cccccccccccc6666', 'lavalink', false);
    await expect(client().start('dmp-bot-player-6')).rejects.toBeInstanceOf(ContainerNotOwnedError);
    expect(containers['dmp-bot-player-6'].running).toBe(false);
  });

  it('refuses a container with no labels at all', async () => {
    containers['dmp-bot-player-6'] = { id: 'dddddddddddd6666', running: false, labels: {} };
    await expect(client().start('dmp-bot-player-6')).rejects.toBeInstanceOf(ContainerNotOwnedError);
  });

  it('cannot start a container that does not exist', async () => {
    await expect(client().start('dmp-bot-player-6')).rejects.toThrow(/no container named/);
  });
});

/**
 * The smallest Docker Engine client the scaler needs: inspect, start, stop.
 *
 * Talks HTTP over the Unix socket with Node's own `http` module, so the image
 * gains no dependency. The socket itself can do anything to the host, so this
 * client is the fence: it refuses every container that is not on the
 * allow-list it was built with, and offers no other operation. Nothing else in
 * the scaler talks to the socket.
 */
import { request } from 'node:http';

import type { ContainerStatus } from '@discord-music/shared';

/** The only shape of name this client will ever act on. */
export const MANAGED_CONTAINER_PATTERN = /^dmp-bot-player-\d+$/;

/** Seconds Docker waits for a graceful shutdown before killing the container. */
export const STOP_TIMEOUT_SECONDS = 20;

const REQUEST_TIMEOUT_MS = 30_000;

export class ContainerNotAllowedError extends Error {
  constructor(name: string) {
    super(`Refusing to touch container "${name}": it is not a managed player.`);
    this.name = 'ContainerNotAllowedError';
  }
}

export interface DockerClient {
  status(name: string): Promise<ContainerStatus>;
  /** Resolves once Docker has started it (or it was already running). */
  start(name: string): Promise<void>;
  /** Resolves once it has stopped (or was already stopped). */
  stop(name: string): Promise<void>;
}

interface Response {
  readonly status: number;
  readonly body: string;
}

export function createDockerClient(options: {
  readonly socketPath: string;
  /** Container names this client may act on. Each must match the pattern above. */
  readonly allowed: ReadonlySet<string>;
}): DockerClient {
  for (const name of options.allowed) {
    if (!MANAGED_CONTAINER_PATTERN.test(name)) throw new ContainerNotAllowedError(name);
  }

  const guard = (name: string): string => {
    if (!options.allowed.has(name) || !MANAGED_CONTAINER_PATTERN.test(name)) {
      throw new ContainerNotAllowedError(name);
    }
    return encodeURIComponent(name);
  };

  const call = (method: 'GET' | 'POST', path: string): Promise<Response> =>
    new Promise((resolve, reject) => {
      const req = request(
        { socketPath: options.socketPath, method, path, timeout: REQUEST_TIMEOUT_MS },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
          });
          res.on('error', reject);
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Docker API ${method} ${path} timed out`));
      });
      req.on('error', reject);
      req.end();
    });

  const expect = (response: Response, ok: readonly number[], what: string): void => {
    if (!ok.includes(response.status)) {
      throw new Error(`Docker could not ${what}: HTTP ${String(response.status)} ${response.body}`);
    }
  };

  return {
    async status(name) {
      const response = await call('GET', `/containers/${guard(name)}/json`);
      if (response.status === 404) return 'missing';
      expect(response, [200], `inspect ${name}`);
      const parsed = JSON.parse(response.body) as { State?: { Running?: boolean } };
      return parsed.State?.Running === true ? 'running' : 'stopped';
    },
    async start(name) {
      // 204 started, 304 already running.
      expect(await call('POST', `/containers/${guard(name)}/start`), [204, 304], `start ${name}`);
    },
    async stop(name) {
      // 204 stopped, 304 already stopped.
      expect(
        await call('POST', `/containers/${guard(name)}/stop?t=${String(STOP_TIMEOUT_SECONDS)}`),
        [204, 304],
        `stop ${name}`,
      );
    },
  };
}

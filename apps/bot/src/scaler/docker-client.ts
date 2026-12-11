/**
 * The smallest Docker Engine client the scaler needs: inspect, start, stop.
 *
 * Talks HTTP over the Unix socket with Node's own `http` module, so the image
 * gains no dependency. The socket itself can do anything to the host, so this
 * client is the fence: it refuses every container that is not on the
 * allow-list it was built with, and offers no other operation. Nothing else in
 * the scaler talks to the socket.
 *
 * Three checks stand between a request and Docker: the name must match
 * `dmp-bot-player-N`, it must be on the allow-list the client was built with,
 * and the container Docker returns must carry our compose project's labels for
 * that very player. Only then is it started or stopped, by its id.
 */
import { request } from 'node:http';

import type { ContainerStatus } from '@discord-music/shared';

/** The only shape of name this client will ever act on. */
export const MANAGED_CONTAINER_PATTERN = /^dmp-bot-player-\d+$/;

/**
 * The compose project our containers belong to (`name:` in
 * docker/docker-compose.yml). Docker stamps it on every container compose
 * creates, together with the service name.
 */
export const COMPOSE_PROJECT = 'discord-music';

/** Seconds Docker waits for a graceful shutdown before killing the container. */
export const STOP_TIMEOUT_SECONDS = 20;

const REQUEST_TIMEOUT_MS = 30_000;

export class ContainerNotAllowedError extends Error {
  constructor(name: string) {
    super(`Refusing to touch container "${name}": it is not a managed player.`);
    this.name = 'ContainerNotAllowedError';
  }
}

/**
 * A container has the right name but was not created by our compose project
 * for that player. Something else owns it, so it is left alone.
 */
export class ContainerNotOwnedError extends Error {
  constructor(name: string) {
    super(
      `Refusing to touch container "${name}": it is not the ${COMPOSE_PROJECT} player of that name.`,
    );
    this.name = 'ContainerNotOwnedError';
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

  /**
   * Look a container up and prove it is ours.
   *
   * The name alone is not proof: another project on this host could, however
   * unlikely, create a container with the same name. Compose labels every
   * container it creates with its project and service, so a container counts
   * as ours only when both match. The id that comes back is what start and
   * stop then use, so the container acted on is the one that was checked.
   */
  const inspect = async (
    name: string,
  ): Promise<{ readonly id: string; readonly running: boolean } | undefined> => {
    const response = await call('GET', `/containers/${guard(name)}/json`);
    if (response.status === 404) return undefined;
    expect(response, [200], `inspect ${name}`);
    const parsed = JSON.parse(response.body) as {
      Id?: string;
      State?: { Running?: boolean };
      Config?: { Labels?: Record<string, string> | null };
    };
    const labels = parsed.Config?.Labels ?? {};
    const service = name.replace(/^dmp-/, '');
    if (
      typeof parsed.Id !== 'string' ||
      !/^[0-9a-f]{12,64}$/.test(parsed.Id) ||
      labels['com.docker.compose.project'] !== COMPOSE_PROJECT ||
      labels['com.docker.compose.service'] !== service
    ) {
      throw new ContainerNotOwnedError(name);
    }
    return { id: parsed.Id, running: parsed.State?.Running === true };
  };

  const owned = async (
    name: string,
  ): Promise<{ readonly id: string; readonly running: boolean }> => {
    const found = await inspect(name);
    if (found === undefined) throw new Error(`Docker has no container named ${name}`);
    return found;
  };

  return {
    async status(name) {
      const found = await inspect(name);
      if (found === undefined) return 'missing';
      return found.running ? 'running' : 'stopped';
    },
    async start(name) {
      const { id } = await owned(name);
      // 204 started, 304 already running.
      expect(await call('POST', `/containers/${id}/start`), [204, 304], `start ${name}`);
    },
    async stop(name) {
      const { id } = await owned(name);
      // 204 stopped, 304 already stopped.
      expect(
        await call('POST', `/containers/${id}/stop?t=${String(STOP_TIMEOUT_SECONDS)}`),
        [204, 304],
        `stop ${name}`,
      );
    },
  };
}

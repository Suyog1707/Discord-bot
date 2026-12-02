/**
 * The initial-response gate for an immediate command.
 *
 * Normally the router defers every command ("thinking…") and the command later
 * edits that reply: two Discord round trips, ~0.4 s each from the VPS. An
 * immediate command skips the placeholder. The router sends nothing, and the
 * command's first response BECOMES the initial interaction callback.
 *
 * Commands are written against the deferred model (`editReply`, `followUp`),
 * so this gate wraps the response methods on the one rehydrated instance and
 * translates, rather than touching 25 command files. It has one job that must
 * never go wrong: exactly ONE initial response is ever sent, and anything
 * after it is an edit or a follow-up.
 *
 *   pending ──first call──▶ initiating ──ok──▶ sent
 *      ▲                        │
 *      │      ambiguous failure │ 40060 / 10062
 *      └────────────────────────┤────────────▶ dead
 *
 * - `pending`: nothing has been sent. The first response-shaped call becomes
 *   the initial one: `editReply`/`followUp` become `reply`, a `reply` goes out
 *   as it is, a `deferReply` goes out as it is.
 * - `initiating`: one initial request is in flight. Every call waits for it,
 *   then re-enters against whatever state it left behind.
 * - `sent`: the initial response exists (a reply, or a defer). Calls pass
 *   through, except that a second `reply` becomes a `followUp` (or an edit
 *   after a defer — see `whenSent`).
 * - `dead`: Discord said 40060 (somebody else answered first — the router, on
 *   a pickup race) or 10062 (expired). The failing call rethrows Discord's own
 *   error; every later call rejects with an error carrying the same `code`, so
 *   `isDeadInteraction` is true for it. Nothing is ever sent again.
 *
 * An initial request that fails with anything else (5xx, a timeout) may or may
 * not have landed. The gate goes back to `pending`: the next response retries
 * as the initial one. If the first had in fact landed, Discord answers 40060
 * and the gate goes `dead`, so a duplicate is impossible; if it had not, the
 * user still gets their answer (this is how `replyWithError` recovers).
 *
 * The deadline: Discord gives 3 s. If nothing has been sent when `respondBy`
 * arrives the gate defers on the command's behalf, with the same visibility, so
 * a slow command degrades to today's behaviour instead of expiring. The timer
 * is cleared the moment any initial response starts and on `dispose()`.
 *
 * discord.js 14.27 note: after a deferral, `followUp` is a plain
 * `webhook.send`. Discord's API resolves the first follow-up of a deferred
 * interaction by replacing the "thinking…" placeholder, so it is passed
 * through untouched.
 */
import {
  MessageFlags,
  MessageFlagsBitField,
  type ChatInputCommandInteraction,
  type Message,
} from 'discord.js';

import type { Logger } from '../lib/logger.js';

import { isDeadInteraction, UNKNOWN_INTERACTION } from './interaction-response.js';

/** What the initial response was. `defer` is a command's own `deferReply`. */
export type InitialResponseKind = 'reply' | 'deadline-defer' | 'defer';

/** Discord: already acknowledged. */
const ALREADY_ACKNOWLEDGED = 40060;

type GateState = 'pending' | 'initiating' | 'sent' | 'dead';

/** Thrown by every call made after the interaction turned out to be dead. */
export class InteractionGateClosedError extends Error {
  /** Read by `isDeadInteraction`, so callers treat it like Discord's own error. */
  readonly code: unknown;

  constructor(code: unknown) {
    super('The interaction was already answered or has expired; nothing more can be sent');
    this.name = 'InteractionGateClosedError';
    this.code = code ?? UNKNOWN_INTERACTION;
  }
}

export interface ImmediateGateOptions {
  /** The visibility the deferral mode resolved to; decides the ephemeral flag. */
  readonly visibility: 'public' | 'ephemeral';
  /** Wall-clock ms by which something must have been sent. */
  readonly respondBy: number;
  readonly logger: Logger;
  readonly now?: () => number;
}

export interface ImmediateGate {
  /** Stop the deadline timer. Call when the command is finished. */
  dispose(): void;
  /** What the initial response was, or undefined when nothing was sent. */
  initialResponse(): InitialResponseKind | undefined;
  /** For tests and logs. */
  state(): GateState;
}

const gates = new WeakMap<object, ImmediateGate>();

/** The gate installed on this interaction, if it is an immediate one. */
export function immediateGateOf(interaction: object): ImmediateGate | undefined {
  return gates.get(interaction);
}

type Method = (...args: unknown[]) => Promise<unknown>;
type MethodName = 'reply' | 'deferReply' | 'editReply' | 'followUp' | 'deleteReply' | 'fetchReply';
const METHODS: readonly MethodName[] = [
  'reply',
  'deferReply',
  'editReply',
  'followUp',
  'deleteReply',
  'fetchReply',
];

function isEphemeral(options: unknown): boolean {
  if (typeof options !== 'object' || options === null) return false;
  const { flags, ephemeral } = options as { flags?: unknown; ephemeral?: unknown };
  if (ephemeral === true) return true;
  if (flags === undefined || flags === null) return false;
  return (MessageFlagsBitField.resolve(flags as never) & MessageFlags.Ephemeral) !== 0;
}

/**
 * Options for an `editReply` rebuilt as a `reply` (or the reverse).
 *
 * The two accept different shapes: an edit may name a `message`, retain
 * `attachments` or target a `threadId`, none of which a reply takes; a reply
 * carries `flags: Ephemeral`, `withResponse`, `fetchReply` and `tts`, which a
 * webhook edit must not.
 */
function normalise(options: unknown): Record<string, unknown> | null {
  if (typeof options === 'string') return { content: options };
  // A MessagePayload (or anything else odd) is passed whole by the callers.
  if (typeof options !== 'object' || options === null) return {};
  if ('options' in options && 'resolveBody' in options) return null;
  return { ...(options as Record<string, unknown>) };
}

function toReplyOptions(
  options: unknown,
  ephemeral: boolean,
): Record<string, unknown> | { raw: unknown } {
  const base = normalise(options);
  if (base === null) return { raw: options };
  delete base.message;
  delete base.attachments;
  delete base.threadId;
  const resolved = MessageFlagsBitField.resolve((base.flags ?? 0) as never);
  const flags = ephemeral ? resolved | MessageFlags.Ephemeral : resolved;
  if (flags === 0) delete base.flags;
  else base.flags = flags;
  return base;
}

function toEditOptions(options: unknown): unknown {
  const base = normalise(options);
  if (base === null) return options;
  delete base.withResponse;
  delete base.fetchReply;
  delete base.ephemeral;
  delete base.tts;
  if (base.flags !== undefined) {
    const remaining = MessageFlagsBitField.resolve(base.flags as never) & ~MessageFlags.Ephemeral;
    if (remaining === 0) delete base.flags;
    else base.flags = remaining;
  }
  return base;
}

/**
 * Install the gate on a rehydrated interaction.
 *
 * Mutates the instance (the same technique as `holdResponsesUntil`): the
 * originals are captured first and called directly, so the gate never calls
 * itself.
 */
export function installImmediateGate(
  interaction: ChatInputCommandInteraction,
  options: ImmediateGateOptions,
): ImmediateGate {
  const { logger, visibility } = options;
  const now = options.now ?? Date.now;
  const target = interaction as unknown as Record<MethodName, Method>;
  const orig = {} as Record<MethodName, Method>;
  for (const name of METHODS) orig[name] = target[name].bind(interaction);

  let state: GateState = 'pending';
  let kind: InitialResponseKind | undefined;
  let deadCode: unknown;
  /** The kind of an initial attempt that failed without saying whether it landed. */
  let ambiguousKind: InitialResponseKind | undefined;
  /** Set when a 40060 was read as "it had landed"; the call is then re-run once. */
  let recovered = false;
  let closed = false;
  let inFlight: Promise<void> = Promise.resolve();
  let started: { promise: Promise<void>; resolve: () => void } | undefined;
  let timer: NodeJS.Timeout | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const wakeWaiters = (): void => {
    started?.resolve();
    started = undefined;
  };

  /**
   * Make `run` THE initial response. The state flip and `inFlight` are set
   * together, and a synchronous throw from `run` becomes a rejection, so
   * `inFlight` is always a promise that settles.
   */
  const initial = <T>(as: InitialResponseKind, run: () => Promise<T>): Promise<T> => {
    state = 'initiating';
    kind = as;
    recovered = false;
    clearTimer();
    let request: Promise<T>;
    // A throw while building the request is local: nothing was sent, so it is
    // never an ambiguous attempt.
    let builtLocally = false;
    try {
      request = run();
    } catch (error) {
      builtLocally = true;
      request = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    inFlight = request.then(
      () => {
        ambiguousKind = undefined;
        state = 'sent';
        wakeWaiters();
      },
      (error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === ALREADY_ACKNOWLEDGED && ambiguousKind !== undefined) {
          // An earlier attempt failed without saying whether it landed, and
          // this retry was told it had: the response exists, so the command
          // can still edit or follow up on it.
          kind = ambiguousKind;
          ambiguousKind = undefined;
          state = 'sent';
          // discord.js never saw it land, so its own fields still say
          // nothing was sent and the originals would refuse to edit.
          if (kind === 'reply') interaction.replied = true;
          else interaction.deferred = true;
          interaction.ephemeral = visibility === 'ephemeral';
          recovered = true;
        } else if (builtLocally) {
          state = 'pending';
          kind = undefined;
        } else if (isDeadInteraction(error)) {
          state = 'dead';
          deadCode = code;
          logger.warn(
            { discordCode: deadCode, initialResponse: as },
            'Initial response refused: someone else answered or the interaction expired',
          );
        } else if (interaction.replied || interaction.deferred) {
          // discord.js saw it land (e.g. the reply went out but the fetch of
          // the Message failed): it exists, so edits and follow-ups can work.
          ambiguousKind = undefined;
          state = 'sent';
        } else {
          // May or may not have landed. A retry is safe: Discord answers a
          // duplicate with 40060, which is then read as "it had landed".
          ambiguousKind = as;
          state = 'pending';
          kind = undefined;
        }
        wakeWaiters();
      },
    );
    return request;
  };

  /** `reply` that hands back the created Message, like `editReply` does. */
  const replyForMessage = async (replyOptions: unknown): Promise<unknown> => {
    const built = replyOptions as Record<string, unknown> & { raw?: unknown };
    if ('raw' in built && Object.keys(built).length === 1) {
      await orig.reply(built.raw);
      return orig.fetchReply();
    }
    const response = (await orig.reply({ ...built, withResponse: true })) as
      { resource?: { message?: Message | null } | null } | undefined;
    return response?.resource?.message ?? (await orig.fetchReply());
  };

  const whilePending = (name: MethodName, args: unknown[]): Promise<unknown> => {
    const [first] = args;
    switch (name) {
      case 'editReply':
        return initial('reply', () =>
          replyForMessage(toReplyOptions(first, visibility === 'ephemeral')),
        );
      case 'followUp':
        // The command's visibility applies, as for editReply; the caller's own
        // flags (an ephemeral follow-up) are kept too.
        return initial('reply', () =>
          replyForMessage(toReplyOptions(first, visibility === 'ephemeral')),
        );
      case 'reply':
        return initial('reply', () => orig.reply(first));
      case 'deferReply':
        return initial('defer', () => orig.deferReply(first));
      case 'deleteReply':
        // Nothing exists to delete yet.
        return Promise.resolve();
      case 'fetchReply': {
        if (closed) return Promise.reject(new Error('The command finished without responding'));
        started ??= (() => {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => {
            resolve = done;
          });
          return { promise, resolve };
        })();
        return started.promise.then(() => run(name, args));
      }
    }
  };

  const whenSent = async (name: MethodName, args: unknown[]): Promise<unknown> => {
    const [first] = args;
    if (name !== 'reply') return orig[name](...args);

    if (kind === 'reply') return orig.followUp(first);

    // The initial response was a defer, so a second `reply` is an edit of the
    // placeholder. A private message cannot be edited into a public
    // placeholder, so mirror `rejectGuard`: remove it, then follow up.
    if (isEphemeral(first) && !interaction.ephemeral) {
      await orig.deleteReply();
      return orig.followUp(first);
    }
    return orig.editReply(toEditOptions(first));
  };

  const run = (name: MethodName, args: unknown[]): Promise<unknown> => {
    if (state === 'initiating') return inFlight.then(() => run(name, args));
    if (state === 'dead') return Promise.reject(new InteractionGateClosedError(deadCode));
    if (state !== 'pending') return whenSent(name, args);
    return whilePending(name, args).catch((error: unknown) => {
      // The 40060 meant the response exists: do what the caller asked as a
      // call on a sent interaction, once.
      if (!recovered) throw error;
      recovered = false;
      return whenSent(name, args);
    });
  };

  for (const name of METHODS) {
    target[name] = (...args: unknown[]) => run(name, args);
  }

  const deadline = (): void => {
    timer = undefined;
    if (state !== 'pending') return;
    initial('deadline-defer', () =>
      orig.deferReply(visibility === 'ephemeral' ? { flags: MessageFlags.Ephemeral } : {}),
    ).catch((error: unknown) => {
      // Already counted in `initial`; a retryable failure is just logged.
      if (!isDeadInteraction(error)) {
        logger.error({ err: error }, 'Deadline deferral failed');
      }
    });
  };
  timer = setTimeout(deadline, Math.max(0, options.respondBy - now()));
  timer.unref();

  const gate: ImmediateGate = {
    dispose: () => {
      clearTimer();
      closed = true;
      if (state === 'pending') {
        logger.warn('Command finished without responding; nothing was sent');
      }
      wakeWaiters();
    },
    initialResponse: () => kind,
    state: () => state,
  };
  gates.set(interaction, gate);
  return gate;
}

const firstResponses = new WeakMap<object, () => number | undefined>();

/**
 * Record when the first content-bearing response completed, in ms since the
 * interaction was created.
 *
 * Content-bearing: a `reply`, or an `editReply`/`followUp`. A bare
 * `deferReply` (the router's, the deadline's) is not: the user is still
 * looking at "thinking…". Installed outermost by the dispatcher, so it sees a
 * command's calls the way the command made them, in both modes, and its own
 * wrapping order does not matter to `holdResponsesUntil` or the gate (it
 * calls whatever was on the instance).
 */
export function trackFirstResponse(
  interaction: ChatInputCommandInteraction,
  now: () => number = Date.now,
): () => number | undefined {
  const existing = firstResponses.get(interaction);
  if (existing !== undefined) return existing;

  let elapsed: number | undefined;
  const target = interaction as unknown as Record<string, Method | undefined>;
  for (const name of ['reply', 'editReply', 'followUp'] as const) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = async (...args: unknown[]) => {
      const result = await original.apply(interaction, args);
      elapsed ??= now() - interaction.createdTimestamp;
      return result;
    };
  }
  const read = (): number | undefined => elapsed;
  firstResponses.set(interaction, read);
  return read;
}

/**
 * Release in-process caches once a bot has been idle for a while.
 *
 * A bot with no room has nobody waiting on a lookup, yet its caches keep
 * whatever the last session filled them with — up to thousands of search and
 * metadata entries, in each of the seven processes. After a quiet spell they
 * are dropped once; the next session refills them (from Redis where there is a
 * shared tier), so the cost is a few round trips at the start of it.
 *
 * Driven from an existing timer rather than owning one: `tick` is called with
 * the current room count, and does nothing until the bot has been idle for
 * `idleAfterMs`. It trims once per idle spell, not on every tick.
 */
export interface IdleTrimOptions {
  /** How long with no rooms before trimming. */
  readonly idleAfterMs: number;
  /** Drops the caches; returns how many entries went. */
  readonly trim: () => number;
  /** Told what was trimmed, for the log. */
  readonly onTrim?: (released: number) => void;
  readonly now?: () => number;
}

/** Ten minutes: longer than a pause between songs or a channel hop. */
export const IDLE_TRIM_AFTER_MS = 10 * 60_000;

export class IdleTrimmer {
  readonly #opts: IdleTrimOptions;
  readonly #now: () => number;
  /** When the bot last had no rooms after having some; undefined while busy. */
  #idleSince: number | undefined;
  #trimmed = false;

  constructor(opts: IdleTrimOptions) {
    this.#opts = opts;
    this.#now = opts.now ?? Date.now;
    // A fresh process counts as idle from its start.
    this.#idleSince = this.#now();
  }

  tick(roomCount: number): void {
    if (roomCount > 0) {
      this.#idleSince = undefined;
      this.#trimmed = false;
      return;
    }
    const now = this.#now();
    this.#idleSince ??= now;
    if (this.#trimmed || now - this.#idleSince < this.#opts.idleAfterMs) return;

    this.#trimmed = true;
    const released = this.#opts.trim();
    this.#opts.onTrim?.(released);
  }
}

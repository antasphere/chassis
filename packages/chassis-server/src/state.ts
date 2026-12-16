import type { Logger } from './logger.js';

/**
 * Process-local runtime state. This is NOT application state (which lives in
 * Postgres per the statelessness invariant) — it is the lifecycle of this one
 * replica: readiness for /readyz and the draining flag for graceful shutdown.
 */
export interface RuntimeState {
  ready: boolean;
  reason: string;
  draining: boolean;
  /**
   * A fail-closed boot verdict (PRDCT-1809): when set, every route except
   * liveness, readiness and metrics answers 503 `service_closed` with this
   * reason. Readiness alone does not stop the API — the single-host
   * deployment's healthcheck watches /healthz — so a boot that found
   * something it must not serve (an erasure it could not replay) closes the
   * surface itself until an operator resolves it and restarts.
   */
  closed: string | null;
}

export function createRuntimeState(): RuntimeState {
  return { ready: false, reason: 'booting', draining: false, closed: null };
}

/** The booted replicas of this process, each told of an exception nothing caught. */
const closeOnUncaught = new Set<(err: unknown) => void>();
/**
 * The one process listener, registered while at least one boot is in the set
 * and removed when the set empties (PRDCT-6532): a listener left behind with
 * nothing to tell would mark every later exception as handled, so a process
 * whose boots all failed would swallow a crash and end silently with code 0
 * instead of Node's own report and code 1.
 */
const onUncaught = (err: unknown) => {
  for (const each of closeOnUncaught) each(err);
};

/** What an exception nothing caught does to this replica (`UNCAUGHT_EXCEPTION`). */
export interface UncaughtExceptionOptions {
  /**
   * `close` (the default, 2.1's behaviour): the service surface closes until
   * an operator restarts. `exit`: the exception is logged and the process
   * ends, for a host that starts a fresh instance on its own (PRDCT-6525).
   */
  mode?: 'close' | 'exit';
  /** How the process ends under `exit` (a test observes it without ending the runner). */
  exit?: (code: number) => void;
}

/**
 * The last resort (PRDCT-3583): an exception nothing caught is logged at
 * error level and closes the service surface (`state.closed`, 503
 * `service_closed`, the verdict on /readyz) instead of ending the process
 * with every request in flight. One process listener, however many boots
 * share the process (a test file boots several); each boot registers its own
 * state and logger.
 *
 * Under `mode: 'exit'` the boot's entry logs the exception at fatal level,
 * flushes the logger and ends the process with code 1 instead: on a host
 * that replaces a dead instance (function hosting), a closed instance would
 * answer 503 until it is recycled, an exited one is replaced at once.
 */
export function closeOnUncaughtException(
  state: RuntimeState,
  logger: Logger,
  options: UncaughtExceptionOptions = {}
): () => void {
  let close: (err: unknown) => void;
  if (options.mode === 'exit') {
    const exit = options.exit ?? ((code: number) => process.exit(code));
    close = (err) => {
      logger.fatal({ err }, 'uncaught exception: the process exits (UNCAUGHT_EXCEPTION=exit)');
      try {
        // pino's flush is synchronous on its default (synchronous) destination.
        logger.flush();
      } catch {
        // a destination that cannot flush now loses nothing the exit would not
      }
      exit(1);
    };
  } else {
    close = (err) => {
      logger.error({ err }, 'uncaught exception: the service closes until an operator restarts it');
      state.ready = false;
      // the exception itself stays in the log: /readyz is no place for its message
      state.reason =
        'refusing to serve: an uncaught exception left this process in an unknown state; see the container log, then restart';
      state.closed ??= state.reason;
    };
  }
  closeOnUncaught.add(close);
  if (closeOnUncaught.size === 1) process.on('uncaughtException', onUncaught);
  // A boot that fails after registering takes its entry back (PRDCT-6532):
  // a retried boot never piles up the entries of the boots that failed.
  return () => {
    if (closeOnUncaught.delete(close) && closeOnUncaught.size === 0) {
      process.off('uncaughtException', onUncaught);
    }
  };
}

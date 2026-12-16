import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/logger.js';
import { closeOnUncaughtException, createRuntimeState } from '../../src/state.js';

/**
 * `UNCAUGHT_EXCEPTION` (PRDCT-6525): under `close` (the default) an exception
 * nothing caught closes the boot's service surface, as in 2.1; under `exit`
 * it is logged at fatal level, the logger flushed, and the process ended
 * with code 1, through the injected `exit` so the runner survives. One
 * process listener serves every registered boot.
 */

const calls: string[] = [];
/** What each registration hands back, to take every entry back at the end. */
const registered: Array<() => void> = [];

function fakeLogger(): Logger & {
  fatal: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
} {
  return {
    fatal: vi.fn(() => calls.push('fatal')),
    error: vi.fn(() => calls.push('error')),
    flush: vi.fn(() => calls.push('flush'))
  } as unknown as Logger & {
    fatal: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    flush: ReturnType<typeof vi.fn>;
  };
}

const before = new Set(process.listeners('uncaughtException'));
const added = () => process.listeners('uncaughtException').filter((l) => !before.has(l));

afterAll(() => {
  for (const listener of added()) process.off('uncaughtException', listener);
});

describe('closeOnUncaughtException', () => {
  const closeState = createRuntimeState();
  const closeLogger = fakeLogger();
  const exitState = createRuntimeState();
  const exitLogger = fakeLogger();
  const exit = vi.fn((code: number) => {
    calls.push(`exit:${code}`);
  });

  it('registers ONE process listener for every boot, whatever its mode', () => {
    registered.push(closeOnUncaughtException(closeState, closeLogger));
    registered.push(closeOnUncaughtException(exitState, exitLogger, { mode: 'exit', exit }));
    expect(added()).toHaveLength(1);
  });

  it('close (the default) closes the surface; exit logs fatal, flushes, then exits with 1 and closes nothing', () => {
    const [listener] = added();
    const err = new Error('a listener nobody attached');
    (listener as (err: Error) => void)(err);

    expect(closeState.closed).toMatch(/uncaught exception/);
    expect(closeState.ready).toBe(false);
    expect(closeLogger.error).toHaveBeenCalledWith({ err }, expect.stringMatching(/^uncaught exception: /));
    expect(closeLogger.fatal).not.toHaveBeenCalled();

    expect(exitState.closed).toBeNull();
    expect(exitLogger.fatal).toHaveBeenCalledWith({ err }, expect.stringMatching(/^uncaught exception: /));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    // the log line, then the flush, then the exit: nothing logged is lost to the exit
    expect(calls.slice(calls.indexOf('fatal'))).toEqual(['fatal', 'flush', 'exit:1']);
  });

  it('exit still ends the process when the flush throws', () => {
    const state = createRuntimeState();
    const logger = fakeLogger();
    logger.flush.mockImplementation(() => {
      throw new Error('flush refused');
    });
    const ended = vi.fn();
    registered.push(closeOnUncaughtException(state, logger, { mode: 'exit', exit: ended }));
    const [listener] = added();
    (listener as (err: Error) => void)(new Error('again'));
    expect(ended).toHaveBeenCalledWith(1);
  });

  it('a failed boot takes its entry back (PRDCT-6532): its state is no longer closed, and the one listener stays one', () => {
    const forgotten = createRuntimeState();
    const forgottenLogger = fakeLogger();
    const forget = closeOnUncaughtException(forgotten, forgottenLogger);
    forget();
    const kept = createRuntimeState();
    registered.push(closeOnUncaughtException(kept, fakeLogger()));
    expect(added()).toHaveLength(1);
    const [listener] = added();
    (listener as (err: Error) => void)(new Error('after a failed boot'));
    expect(forgotten.closed).toBeNull();
    expect(forgottenLogger.error).not.toHaveBeenCalled();
    expect(kept.closed).toMatch(/uncaught exception/);
  });

  it('the last boot taken back removes the process listener, so a later crash is reported as Node reports it (PRDCT-6532)', () => {
    // Every entry this file registered, taken back: the set empties.
    for (const forget of registered) forget();
    expect(added()).toHaveLength(0);
    // A new boot brings the one listener back.
    const forget = closeOnUncaughtException(createRuntimeState(), fakeLogger());
    expect(added()).toHaveLength(1);
    forget();
    expect(added()).toHaveLength(0);
  });
});

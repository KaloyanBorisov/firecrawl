import type { Logger } from "winston";

const MAX_BACKOFF_MS = 15_000;

/** Delay after the given number of failures in a row: 1s, 2s, 4s, ... 15s. */
export function dependencyBackoffMs(failuresInARow: number): number {
  return Math.min(1000 * 2 ** (failuresInARow - 1), MAX_BACKOFF_MS);
}

/**
 * Repeats a call to Postgres or RabbitMQ until it succeeds, so an outage makes
 * a worker wait instead of exit. Returns null once `shouldStop` is true, which
 * is asked after every failure. Only for calls that are safe to
 * repeat.
 */
export async function retryUntilAvailable<T>(
  operation: () => Promise<T>,
  options: {
    logger: Pick<Logger, "error">;
    message: string;
    shouldStop: (failuresInARow: number) => boolean;
  },
): Promise<{ value: T } | null> {
  let failuresInARow = 0;
  while (true) {
    try {
      return { value: await operation() };
    } catch (error: unknown) {
      failuresInARow++;
      options.logger.error(options.message, { error, failuresInARow });
      if (options.shouldStop(failuresInARow)) {
        return null;
      }
      const delay = dependencyBackoffMs(failuresInARow);
      await new Promise<void>(resolve => {
        setTimeout(resolve, delay);
      });
    }
  }
}

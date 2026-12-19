import type { Logger } from "winston";

const MAX_BACKOFF_MS = 15_000;

// About 30 seconds of retries. A job lock, renewed every 15 seconds while the job
// runs, expires after a minute.
const MAX_JOB_STATUS_ATTEMPTS = 6;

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

/**
 * Records how a job ended, riding out a short outage. Repeating the update is
 * safe: it only applies while this worker holds the job's lock. If every
 * attempt fails, the lock expires and the job runs again.
 */
export async function recordJobOutcome(
  update: () => Promise<boolean>,
  logger: Pick<Logger, "error" | "warn">,
): Promise<void> {
  const updated = await retryUntilAvailable(update, {
    logger,
    message: "Could not record the job outcome, retrying",
    shouldStop: failures => failures >= MAX_JOB_STATUS_ATTEMPTS,
  });
  if (!updated?.value) {
    logger.warn("Could not update job status");
  }
}

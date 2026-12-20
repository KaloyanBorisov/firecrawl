import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dependencyBackoffMs,
  recordJobOutcome,
  retryUntilAvailable,
} from "./dependency-retry";

describe("retryUntilAvailable", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const logger = { error: vi.fn() };
  const message = "queue unreachable";

  it("waits out an outage and returns the value", async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue("job");
    const result = retryUntilAvailable(operation, {
      logger,
      message,
      shouldStop: () => false,
    });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(result).resolves.toEqual({ value: "job" });
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it("does not repeat a call that answered null", async () => {
    const operation = vi.fn(async () => null);
    await expect(
      retryUntilAvailable(operation, {
        logger,
        message,
        shouldStop: () => false,
      }),
    ).resolves.toEqual({ value: null });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("gives up when told to stop", async () => {
    const operation = vi.fn(async () => {
      throw new Error("down");
    });
    const result = retryUntilAvailable(operation, {
      logger,
      message,
      shouldStop: failures => failures >= 2,
    });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(result).resolves.toBeNull();
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("retries recording a job outcome, then leaves it to the lock", async () => {
    const warn = vi.fn();
    const update = vi.fn(async () => {
      throw new Error("down");
    });
    const result = recordJobOutcome(update, { error: vi.fn(), warn });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledTimes(6);
    expect(warn).toHaveBeenCalledWith("Could not update job status");
  });

  it("backs off up to 15 seconds", () => {
    expect([1, 2, 3, 4, 5, 50].map(dependencyBackoffMs)).toEqual([
      1000, 2000, 4000, 8000, 15_000, 15_000,
    ]);
  });
});

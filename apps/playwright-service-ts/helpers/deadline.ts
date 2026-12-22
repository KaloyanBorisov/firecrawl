/**
 * Time left for one step of a scrape, in ms. Every step shares one deadline, so
 * waits cannot add up to more than the scrape's timeout.
 */
export type TimeLeft = () => number;

// Playwright treats a timeout of 0 as "no timeout", so never go below 1.
const until = (time: number): TimeLeft => () => Math.max(1, time - Date.now());

/**
 * `total` runs to the end of the timeout. `forStep` ends a little earlier, so
 * that an error saying what was missing reaches the caller before the caller
 * gives up with a generic timeout.
 */
export const startDeadline = (startedAt: number, timeout: number) => ({
  total: until(startedAt + timeout),
  forStep: until(startedAt + timeout - Math.min(1500, timeout * 0.2)),
});

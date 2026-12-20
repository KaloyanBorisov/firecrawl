import type { Page } from 'playwright';

const isNavigatingError = (error: unknown): boolean =>
  error instanceof Error &&
  /page is navigating and changing the content|Execution context was destroyed/.test(
    error.message,
  );

/**
 * page.content() for pages that replace themselves after opening, as some sites
 * do when they refresh a login. Reading during such a reload fails, or returns
 * only the first part of the new document, so wait for the new document and
 * read that one. `settle` repeats the caller's own waits, since the new document
 * starts over. Fails after `timeout` ms of reloading.
 */
export const readContent = async (
  page: Page,
  timeout: number,
  settle: () => Promise<void> = async () => {},
): Promise<string> => {
  const deadline = Date.now() + timeout;
  // Once only: a script that calls document.open() without close() leaves the
  // page in the loading state for good.
  let waitedForLoading = false;
  for (;;) {
    try {
      const loading = await page.evaluate(() => document.readyState === 'loading');
      if (!loading || waitedForLoading) return await page.content();
      waitedForLoading = true;
    } catch (error) {
      if (!isNavigatingError(error) || Date.now() >= deadline) throw error;
    }
    console.log('Page is reloading, waiting for the new document');
    await page.waitForLoadState('domcontentloaded', {
      timeout: Math.max(1, deadline - Date.now()),
    });
    await settle();
  }
};

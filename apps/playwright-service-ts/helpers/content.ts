import type { Page, Response } from 'playwright';

/**
 * Follows which response the page's current document came from. A response
 * arrives before its document replaces the old one, and a 204 or a download
 * never does, so it counts only once the page has navigated to it. Call before
 * the first navigation. The returned function gives null for a document that
 * came from no response: about:blank, or the browser's own error page.
 */
export const trackDocumentResponse = (page: Page): (() => Response | null) => {
  let pending: Response | null = null;
  let current: Response | null = null;
  page.on('response', (response) => {
    const request = response.request();
    if (request.isNavigationRequest() && response.frame() === page.mainFrame()) {
      pending = response;
    }
  });
  page.on('requestfailed', (request) => {
    if (pending?.request() === request) pending = null;
  });
  page.on('framenavigated', (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url();
    if (pending && pending.url().split('#')[0] === url.split('#')[0]) {
      current = pending;
      pending = null;
    } else if (/^(about|chrome-error):/.test(url)) {
      current = null;
    }
    // Anything else is a history or hash change within the same document.
  });
  return () => current;
};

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
 * starts over. Fails after `timeout` ms of reloading. The URL returned is the
 * one of the document that was read.
 */
export const readContent = async (
  page: Page,
  timeout: number,
  settle: () => Promise<void> = async () => {},
): Promise<{ html: string; url: string }> => {
  const deadline = Date.now() + timeout;
  // Once only: a script that calls document.open() without close() leaves the
  // page in the loading state for good.
  let waitedForLoading = false;
  for (;;) {
    try {
      const loading = await page.evaluate(() => document.readyState === 'loading');
      if (!loading || waitedForLoading) {
        const html = await page.content();
        return { html, url: page.url() };
      }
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

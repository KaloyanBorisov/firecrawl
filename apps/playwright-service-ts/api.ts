import type { Server as HttpServer } from 'node:http';
import express, { Request, Response } from 'express';
import {
  chromium,
  BrowserContext,
  Route,
  Request as PlaywrightRequest,
  Page,
  errors as playwrightErrors,
} from 'playwright';
import dotenv from 'dotenv';
import { getError } from './helpers/get_error';
import { Server } from 'proxy-chain';
import { isInternalHost, ssrfPrepareRequest } from './helpers/ssrf';
import {
  ActionFailedError,
  PageAction,
  runActions,
  UnsupportedActionError,
  validateActions,
} from './helpers/actions';
import {
  isValidProfileName,
  loadProfile,
  ProfileOptions,
  redactHeaders,
  saveProfile,
  shouldSaveProfile,
  withProfileLock,
} from './helpers/profiles';
import { readContent, trackDocumentResponse } from './helpers/content';
import { startDeadline } from './helpers/deadline';
import { createBrowserManager } from './browser-manager';
import {
  buildDesktopChromeUserAgent,
  resolveContextUserAgent,
} from './helpers/user_agent';

dotenv.config();

const app = express();
const port = process.env.PORT || 3003;

app.use(express.json());

const BLOCK_MEDIA =
  (process.env.BLOCK_MEDIA || 'False').toUpperCase() === 'TRUE';
// Playwright resource types skipped when BLOCK_MEDIA is on. Documents, scripts,
// stylesheets and XHR/fetch still load, so page content renders as before.
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

// 'load' waits for every ad/tracker script and image; 'domcontentloaded'
// returns as soon as the DOM is parsed (wait_after_load still applies).
type PageWaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
const PAGE_WAIT_UNTIL: PageWaitUntil = (() => {
  const v = (process.env.PAGE_WAIT_UNTIL || 'domcontentloaded').toLowerCase();
  return v === 'load' || v === 'networkidle' ? v : 'domcontentloaded';
})();
const MAX_CONCURRENT_PAGES = Math.max(
  1,
  Number.parseInt(process.env.MAX_CONCURRENT_PAGES ?? '10', 10) || 10,
);
const ALLOW_LOCAL_WEBHOOKS =
  (process.env.ALLOW_LOCAL_WEBHOOKS || 'False').toUpperCase() === 'TRUE';

// Upper bound on how long a page/context close is allowed to take before we
// give up on it. A wedged Chromium renderer can make close() hang forever, and
// the scrape handler must still be able to release its semaphore permit.
const CLOSE_TIMEOUT_MS = Math.max(
  1000,
  Number.parseInt(process.env.CLOSE_TIMEOUT_MS ?? '10000', 10) || 10000,
);
// How long running scrapes may take to finish on shutdown. Docker kills the
// container 10 s after asking it to stop, and closing the browser takes time.
const DRAIN_TIMEOUT_MS = 8000;

// Having zero available permits is normal: callers routinely have more scrapes
// in flight than MAX_CONCURRENT_PAGES, and requests queue. What is not normal
// is zero permits with no permit changing hands for longer than any single
// scrape could legitimately take. /scrape defaults to a 15s timeout and callers
// pass larger values plus wait_after_load, so the default here is deliberately
// generous -- saturation alone must never be reported as unhealthy.
const HEALTH_STALL_THRESHOLD_MS = Math.max(
  1000,
  Number.parseInt(process.env.HEALTH_STALL_THRESHOLD_MS ?? '180000', 10) ||
    180000,
);

// "basic" launches Chromium without the flag that sets navigator.webdriver, the
// first thing sites check to spot an automated browser. Off by default.
const STEALTH_MODE = (process.env.STEALTH_MODE || 'off').trim().toLowerCase();
if (STEALTH_MODE !== 'off' && STEALTH_MODE !== 'basic') {
  throw new Error(`STEALTH_MODE must be "off" or "basic", not "${STEALTH_MODE}"`);
}

const PROXY_SERVER = process.env.PROXY_SERVER || null;
const PROXY_USERNAME = process.env.PROXY_USERNAME || null;
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || null;

class InsecureConnectionError extends Error {
  constructor(
    public readonly blockedUrl: string,
    reason: string,
  ) {
    super(`Blocked insecure target URL "${blockedUrl}": ${reason}`);
    this.name = 'InsecureConnectionError';
  }
}

class SelectorNotFoundError extends Error {
  constructor(
    public readonly selector: string,
    status: number | undefined,
    cause: unknown,
  ) {
    const reason =
      cause instanceof playwrightErrors.TimeoutError
        ? 'did not appear on the page in time'
        : `could not be used: ${
            cause instanceof Error ? cause.message.split('\n')[0] : String(cause)
          }`;
    const page =
      status !== undefined && status !== 200
        ? ` (the page answered with status ${status})`
        : '';
    super(`waitFor selector "${selector}" ${reason}${page}`);
    this.name = 'SelectorNotFoundError';
  }
}

class NoResponseError extends Error {
  constructor(url: string) {
    super(
      `The page ended on "${url}", which did not come from a server, so it has no status.`,
    );
    this.name = 'NoResponseError';
  }
}

const assertSafeTargetUrl = async (urlString: string): Promise<void> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlString);
  } catch {
    throw new InsecureConnectionError(urlString, 'URL is invalid');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new InsecureConnectionError(
      urlString,
      `unsupported protocol "${parsedUrl.protocol}"`,
    );
  }
  if (!ALLOW_LOCAL_WEBHOOKS && (await isInternalHost(parsedUrl.hostname))) {
    throw new InsecureConnectionError(
      urlString,
      'resolves to a private/internal address',
    );
  }
};

const buildUpstreamProxyUrl = (): string | undefined => {
  if (!PROXY_SERVER) return undefined;
  const server = PROXY_SERVER.includes('://')
    ? PROXY_SERVER
    : `http://${PROXY_SERVER}`;
  const url = new URL(server);
  if (PROXY_USERNAME) url.username = PROXY_USERNAME;
  if (PROXY_PASSWORD) url.password = PROXY_PASSWORD;
  return url.toString();
};

const startSSRFProxy = async (): Promise<number> => {
  const server = new Server({
    port: 0,
    host: '127.0.0.1',
    prepareRequestFunction: ssrfPrepareRequest({
      allowLocal: ALLOW_LOCAL_WEBHOOKS,
      upstreamProxyUrl: buildUpstreamProxyUrl(),
    }),
  });
  await server.listen();
  return server.port;
};

let ssrfProxyPort: number;

type ContextSecurityState = {
  blockedNavigationRequestUrl: string | null;
};
class Semaphore {
  private permits: number;
  private queue: (() => void)[] = [];
  private lastPermitChangeAt: number;

  constructor(permits: number) {
    this.permits = permits;
    // Seed at construction so a freshly started, idle service is never
    // mistaken for a stalled one.
    this.lastPermitChangeAt = Date.now();
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.lastPermitChangeAt = Date.now();
      this.permits--;
      return Promise.resolve();
    }

    // Deliberately not stamped when the caller parks in the queue: during a
    // permit leak acquires keep arriving, they just never succeed. Only a
    // permit actually changing hands counts as progress.

    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.lastPermitChangeAt = Date.now();
    this.permits++;
    if (this.queue.length > 0) {
      const nextResolve = this.queue.shift();
      if (nextResolve) {
        this.permits--;
        nextResolve();
      }
    }
  }

  getAvailablePermits(): number {
    return this.permits;
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getLastPermitChangeAt(): number {
    return this.lastPermitChangeAt;
  }
}
const pageSemaphore = new Semaphore(MAX_CONCURRENT_PAGES);

const AD_SERVING_DOMAINS = [
  'doubleclick.net',
  'adservice.google.com',
  'googlesyndication.com',
  'googletagservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'adsystem.com',
  'adservice.com',
  'adnxs.com',
  'ads-twitter.com',
  'facebook.net',
  'fbcdn.net',
  'amazon-adsystem.com',
];

interface UrlModel {
  url: string;
  wait_after_load?: number;
  timeout?: number;
  headers?: { [key: string]: string };
  check_selector?: string;
  skip_tls_verification?: boolean;
  actions?: PageAction[];
  profile?: ProfileOptions;
}

const browserManager = createBrowserManager(() =>
  chromium.launch({
    headless: true,
    // Playwright would kill the browser at once; shutDown lets scrapes finish.
    handleSIGINT: false,
    handleSIGTERM: false,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu',
      ...(STEALTH_MODE === 'basic'
        ? ['--disable-blink-features=AutomationControlled']
        : []),
    ],
  }),
);
const initializeBrowser = () => browserManager.getBrowser();

const createContext = async (
  skipTlsVerification: boolean = false,
  userAgentOverride?: string,
  storageState?: object,
): Promise<{
  context: BrowserContext;
  securityState: ContextSecurityState;
}> => {
  const browser = await initializeBrowser();
  const userAgent = resolveContextUserAgent(
    userAgentOverride,
    buildDesktopChromeUserAgent(browser.version()),
  );
  const viewport = { width: 1280, height: 800 };
  const securityState: ContextSecurityState = {
    blockedNavigationRequestUrl: null,
  };

  const contextOptions: any = {
    userAgent,
    viewport,
    ignoreHTTPSErrors: skipTlsVerification,
    serviceWorkers: 'block',
    ...(storageState && { storageState }),
  };

  contextOptions.proxy = {
    server: `http://127.0.0.1:${ssrfProxyPort}`,
  };

  const newContext = await browser.newContext(contextOptions);

  // Intercept all requests: drop media/fonts (when BLOCK_MEDIA), enforce the
  // SSRF policy and skip ad servers.
  await newContext.route(
    '**/*',
    async (route: Route, request: PlaywrightRequest) => {
      // Decided by resource type rather than file extension, so images with
      // query strings (photo.jpg?w=800), extension-less CDN URLs and web fonts
      // are caught too. Checked first: an aborted request needs no SSRF lookup.
      if (BLOCK_MEDIA && BLOCKED_RESOURCE_TYPES.has(request.resourceType())) {
        return route.abort();
      }

      const requestUrlString = request.url();
      try {
        await assertSafeTargetUrl(requestUrlString);
      } catch (error) {
        if (error instanceof InsecureConnectionError) {
          if (request.isNavigationRequest()) {
            securityState.blockedNavigationRequestUrl = requestUrlString;
          }
          console.warn(`Blocked request: ${requestUrlString}`);
          return route.abort('blockedbyclient');
        }
        throw error;
      }

      const hostname = new URL(requestUrlString).hostname.toLowerCase();

      if (AD_SERVING_DOMAINS.some((domain) => hostname.includes(domain))) {
        console.log(hostname);
        return route.abort();
      }
      return route.continue();
    },
  );

  return { context: newContext, securityState };
};

// origin + path only: query strings on login redirects can carry tokens.
const safeOriginPath = (u: string): string => {
  try {
    const parsed = new URL(u);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'unknown';
  }
};

// Close a page or context without ever propagating a failure or blocking
// indefinitely. Both are cleanup-only operations, and a rejection or a hang
// here must not stop the caller from releasing its semaphore permit.
const closeQuietly = async (
  what: string,
  closable: { close: () => Promise<void> } | null,
): Promise<void> => {
  if (!closable) return;

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<void>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${CLOSE_TIMEOUT_MS}ms`));
    }, CLOSE_TIMEOUT_MS);
  });

  try {
    await Promise.race([closable.close(), timedOut]);
  } catch (error) {
    console.warn(`Failed to close ${what}:`, error);
  } finally {
    clearTimeout(timer);
  }
};

const isValidUrl = (urlString: string): boolean => {
  try {
    new URL(urlString);
    return true;
  } catch (_) {
    return false;
  }
};

const scrapePage = async (
  page: Page,
  url: string,
  waitUntil: PageWaitUntil,
  waitAfterLoad: number,
  deadline: ReturnType<typeof startDeadline>,
  checkSelector: string | undefined,
  securityState: ContextSecurityState,
  actions: PageAction[] = [],
) => {
  console.log(
    `Navigating to ${url} with waitUntil: ${waitUntil} and timeout: ${deadline.total()}ms`,
  );
  // The page can navigate again during the extra wait or the actions, so follow
  // the current document instead of using the response page.goto returns.
  const documentResponse = trackDocumentResponse(page);
  try {
    await page.goto(url, { waitUntil, timeout: deadline.total() });
  } catch (error) {
    if (securityState.blockedNavigationRequestUrl) {
      throw new InsecureConnectionError(
        securityState.blockedNavigationRequestUrl,
        'navigation to private/internal resource is not allowed',
      );
    }
    throw error;
  }

  const waitForPage = async () => {
    if (waitAfterLoad > 0) {
      await page.waitForTimeout(waitAfterLoad);
    }

    if (checkSelector) {
      try {
        await page.waitForSelector(checkSelector, {
          timeout: deadline.forStep(),
        });
      } catch (error) {
        throw new SelectorNotFoundError(
          checkSelector,
          documentResponse()?.status(),
          error,
        );
      }
    }
  };
  await waitForPage();

  const actionResults =
    actions.length > 0
      ? await runActions(page, actions, deadline.forStep)
      : undefined;

  // After actions the page may be a different one, where the selector need
  // not exist and only a load is worth waiting for.
  const document = await readContent(page, deadline.total(), async () => {
    if (actions.length === 0) await waitForPage();
  });
  // Nothing may be awaited in between: the page can navigate again.
  const response = documentResponse();
  if (!response) throw new NoResponseError(document.url);
  let content = document.html,
    landedUrl = document.url;
  let ct: string | undefined = undefined;
  let etag: string | undefined = undefined;
  const headers = await response.allHeaders();
  ct = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === 'content-type',
  )?.[1];
  const mediaType = ct?.split(';')[0]?.trim().toLowerCase();
  const rawEtag = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === 'etag',
  )?.[1];
  const trimmedEtag = rawEtag?.trim();
  if (trimmedEtag) {
    etag = trimmedEtag;
  }
  if (
    mediaType === 'application/json' ||
    mediaType === 'text/plain' ||
    mediaType === 'text/markdown' ||
    mediaType === 'text/x-markdown'
  ) {
    content = (await response.body()).toString('utf8'); // TODO: determine real encoding
    landedUrl = response.url();
  }

  return {
    content,
    // Where the returned content came from: page.url() for rendered HTML
    // (covers HTTP 3xx and client-side redirects), response.url() for raw
    // JSON/text bodies, which come from the main-document response.
    url: landedUrl,
    status: response.status(),
    contentType: ct,
    actions: actionResults,
    etag,
  };
};

app.get('/health', async (req: Request, res: Response) => {
  const availablePermits = pageSemaphore.getAvailablePermits();
  const msSinceLastPermitChange =
    Date.now() - pageSemaphore.getLastPermitChangeAt();
  // Saturation is healthy; saturation with no progress is not.
  const stalled =
    availablePermits <= 0 &&
    msSinceLastPermitChange > HEALTH_STALL_THRESHOLD_MS;

  try {
    const { context: testContext } = await createContext();
    const testPage = await testContext.newPage();
    await testPage.close();
    await testContext.close();

    res.status(stalled ? 503 : 200).json({
      status: stalled ? 'stalled' : 'healthy',
      maxConcurrentPages: MAX_CONCURRENT_PAGES,
      activePages: MAX_CONCURRENT_PAGES - availablePermits,
      availablePermits,
      queuedRequests: pageSemaphore.getQueueLength(),
      msSinceLastPermitChange,
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({
      status: 'unhealthy',
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    });
  }
});

app.post('/scrape', async (req: Request, res: Response) => {
  const {
    url,
    wait_after_load = 0,
    timeout = 15000,
    headers,
    check_selector,
    skip_tls_verification = false,
    actions: rawActions,
    profile,
  }: UrlModel = req.body;

  if (profile !== undefined && profile !== null) {
    if (typeof profile !== 'object' || !isValidProfileName(profile.name)) {
      return res.status(400).json({
        error: 'Invalid profile name: must match ^[a-z0-9._-]{1,64}$',
        code: 'INVALID_PROFILE',
      });
    }
  }

  let actions: PageAction[];
  try {
    actions = validateActions(rawActions);
  } catch (error) {
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Invalid actions',
      ...(error instanceof UnsupportedActionError && {
        code: 'UNSUPPORTED_ACTION',
        actionType: error.actionType,
      }),
    });
  }

  console.log(`================= Scrape Request =================`);
  console.log(`URL: ${url}`);
  console.log(`Wait After Load: ${wait_after_load}`);
  console.log(`Wait Until: ${PAGE_WAIT_UNTIL}, Block Media: ${BLOCK_MEDIA}`);
  console.log(`Timeout: ${timeout}`);
  console.log(`Headers: ${headers ? JSON.stringify(redactHeaders(headers)) : 'None'}`);
  console.log(`Check Selector: ${check_selector ? check_selector : 'None'}`);
  console.log(`Skip TLS Verification: ${skip_tls_verification}`);
  console.log(
    `Profile: ${profile ? `${profile.name} (save: ${profile.saveChanges !== false})` : 'None'}`,
  );
  console.log(`Actions: ${actions.length ? actions.map(a => a.type).join(', ') : 'None'}`);
  console.log(`==================================================`);

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  if (!isValidUrl(url)) {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  try {
    await assertSafeTargetUrl(url);
  } catch (error) {
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
      });
    }
    throw error;
  }

  await initializeBrowser();

  // acquire() never times out, so under backlog the queue fills with requests
  // whose caller already gave up (the api aborts its fetch at the scrape
  // timeout). Each one would still get a full page load, ahead of live
  // requests. Skip them once they reach the front.
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableFinished) clientGone = true;
  });
  const queuedAt = Date.now();

  await pageSemaphore.acquire();

  const waitedMs = Date.now() - queuedAt;
  if (clientGone || stopping || waitedMs > timeout) {
    pageSemaphore.release();
    if (!clientGone) {
      res.status(503).json({
        error: stopping
          ? 'The service is shutting down'
          : 'Queued longer than the request timeout',
      });
    }
    return;
  }

  let requestContext: BrowserContext | null = null;
  let securityState: ContextSecurityState | null = null;
  let page: Page | null = null;

  try {
    // Extract user-agent from request headers (case-insensitive) so it can
    // be applied at the context level.  Playwright ignores user-agent in
    // setExtraHTTPHeaders when the context already defines one (#2802).
    const userAgentOverride = headers
      ? Object.entries(headers).find(
          ([k]) => k.toLowerCase() === 'user-agent',
        )?.[1]
      : undefined;

    let storageState: object | undefined;
    if (profile) {
      try {
        storageState = await withProfileLock(profile.name, () =>
          loadProfile(profile.name),
        );
      } catch (error) {
        console.error(
          `Failed to load profile "${profile.name}":`,
          error instanceof Error ? error.message : 'unknown error',
        );
        return res
          .status(500)
          .json({ error: `Failed to load profile "${profile.name}".` });
      }
      console.log(
        `Profile "${profile.name}": ${storageState ? 'loaded' : 'not found, starting empty'}`,
      );
    }

    const contextBundle = await createContext(
      skip_tls_verification,
      userAgentOverride,
      storageState,
    );
    requestContext = contextBundle.context;
    securityState = contextBundle.securityState;
    page = await requestContext.newPage();

    if (headers) {
      // A Cookie header passed through setExtraHTTPHeaders is sent on the first
      // request but DROPPED on any redirect hop (the browser regenerates the
      // redirected request from its cookie jar, which is empty). Authenticated
      // sites that 302 (e.g. to /signin when the session looks absent) then
      // land on the login page. Seed the cookie jar instead so Chromium re-sends
      // it on every request, including redirects — matching what a raw HTTP
      // client does.
      const cookieHeader = Object.entries(headers).find(
        ([k]) => k.toLowerCase() === 'cookie',
      )?.[1];
      if (cookieHeader) {
        // Scope cookies to the registrable domain (e.g. ".example.com"), not
        // host-only. Authenticated pages often 302 across sibling subdomains
        // (example.com -> app.example.com); a host-only cookie set for the
        // original host would not be sent to the redirect target, leaving the
        // request unauthenticated. The Cookie header carries no domain info, so
        // we apply the eTLD+1 — broad enough to follow the redirect, and these
        // are first-party cookies being returned to their own origin anyway.
        let cookieDomain: string | undefined;
        try {
          const host = new URL(url).hostname;
          const labels = host.split('.');
          cookieDomain = labels.length > 2 ? labels.slice(-2).join('.') : host;
        } catch {
          cookieDomain = undefined;
        }
        type SeedCookie = {
          name: string;
          value: string;
          url?: string;
          domain?: string;
          path?: string;
        };
        const cookies = cookieHeader
          .split(';')
          .map((pair) => pair.trim())
          .filter(Boolean)
          .map((pair): SeedCookie | null => {
            const eq = pair.indexOf('=');
            if (eq === -1) return null;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            return cookieDomain
              ? { name, value, domain: `.${cookieDomain}`, path: '/' }
              : { name, value, url };
          })
          .filter((c): c is SeedCookie => c !== null);
        if (cookies.length > 0) {
          try {
            await requestContext.addCookies(cookies);
          } catch (error) {
            console.warn('Failed to seed cookies from Cookie header:', error);
          }
        }
      }

      // Remove user-agent (already applied at the context level) and cookie
      // (now seeded into the jar) before forwarding the rest verbatim.
      const filteredHeaders = Object.fromEntries(
        Object.entries(headers).filter(([k]) => {
          const lower = k.toLowerCase();
          return lower !== 'user-agent' && lower !== 'cookie';
        }),
      );
      if (Object.keys(filteredHeaders).length > 0) {
        await page.setExtraHTTPHeaders(filteredHeaders);
      }
    }

    const result = await scrapePage(
      page,
      url,
      PAGE_WAIT_UNTIL,
      wait_after_load,
      // Time spent in the queue counts: the caller's clock runs there too.
      startDeadline(queuedAt, timeout),
      check_selector,
      securityState,
      actions,
    );
    const pageError =
      result.status !== 200 ? getError(result.status) : undefined;

    // Persist refreshed cookies/localStorage, but never overwrite a good
    // session with the state of an error page or a login redirect.
    if (profile) {
      if (shouldSaveProfile(profile, result.status, result.url)) {
        try {
          const state = await requestContext.storageState();
          await withProfileLock(profile.name, () =>
            saveProfile(profile.name, state),
          );
          console.log(`Profile "${profile.name}": saved`);
        } catch (error) {
          console.error(
            `Failed to save profile "${profile.name}":`,
            error instanceof Error ? error.message : 'unknown error',
          );
        }
      } else if (profile.saveChanges !== false) {
        console.log(
          `Profile "${profile.name}": not saved (status ${result.status}, landed on ${safeOriginPath(result.url)})`,
        );
      }
    }

    if (!pageError) {
      console.log(`✅ Scrape successful!`);
    } else {
      console.log(
        `🚨 Scrape failed with status code: ${result.status} ${pageError}`,
      );
    }

    res.json({
      content: result.content,
      pageStatusCode: result.status,
      contentType: result.contentType,
      url: result.url,
      ...(result.actions && { actions: result.actions }),
      ...(result.etag && { etag: result.etag }),
      ...(pageError && { pageError }),
    });
  } catch (error) {
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
      });
    }
    if (error instanceof ActionFailedError) {
      console.error('Action error:', error.message);
      // 200 with a structured error so the API surfaces it as an action
      // error instead of retrying the whole request.
      return res.json({
        content: '',
        pageStatusCode: 200,
        actionError: {
          index: error.index,
          type: error.actionType,
          message: error.message,
        },
      });
    }
    if (error instanceof SelectorNotFoundError) {
      console.error('Selector error:', error.message);
      // Structured for the same reason as actionError.
      return res.json({
        content: '',
        pageStatusCode: 200,
        selectorError: { selector: error.selector, message: error.message },
      });
    }
    if (error instanceof NoResponseError) {
      console.error('Scrape error:', error.message);
      // A failure, so that the API tries another engine.
      return res.status(500).json({ error: error.message });
    }
    console.error('Scrape error:', error);
    res
      .status(500)
      .json({ error: 'An error occurred while fetching the page.' });
  } finally {
    await closeQuietly('page', page);
    await closeQuietly('browser context', requestContext);
    pageSemaphore.release();
  }
});

let server: HttpServer | undefined;
let stopping = false;

// Finish what is running, then exit. Scrapes still in the queue are refused.
const shutDown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, finishing running scrapes`);

  let connectionsOpen = server !== undefined;
  server?.close(() => {
    connectionsOpen = false;
  });
  const running = () =>
    MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits();
  const giveUpAt = Date.now() + DRAIN_TIMEOUT_MS;
  // Both: a scrape whose caller has gone may still be saving its profile.
  while ((connectionsOpen || running() > 0) && Date.now() < giveUpAt) {
    server?.closeIdleConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (running() > 0) {
    console.warn(`Stopping with ${running()} scrape(s) unfinished`);
  }

  await Promise.race([
    browserManager.closeBrowser().catch((error) => {
      console.warn('Failed to close the browser:', error);
    }),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
  console.log('Shut down');
  process.exit(0);
};
process.on('SIGTERM', shutDown);
process.on('SIGINT', shutDown);

const start = async () => {
  // The proxy setting is fixed for the life of the process, so say it once at
  // startup rather than on every /scrape request.
  if (!PROXY_SERVER) {
    console.warn(
      '⚠️ WARNING: No proxy server provided. Your IP address may be blocked.',
    );
  }
  ssrfProxyPort = await startSSRFProxy();
  await initializeBrowser();
  server = app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
  });
};
start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

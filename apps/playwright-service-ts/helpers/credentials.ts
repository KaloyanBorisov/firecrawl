import { getDomain } from 'tldts';
import type { BrowserContext, Page } from 'playwright';

type SeedCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
};

// example.co.uk for www.example.co.uk, me.github.io for me.github.io, and null
// for an IP address or a single-label host such as localhost.
const registrableDomain = (hostname: string): string | null =>
  getDomain(hostname, { allowPrivateDomains: true });

/**
 * Whether a request to `url` may carry the credentials meant for `target`: it
 * goes to the same site, and not over HTTP when the target uses HTTPS. Sibling
 * subdomains count as the same site, because logins redirect between them.
 */
export const mayReceiveCredentials = (target: URL, url: URL): boolean => {
  if (target.protocol === 'https:' && url.protocol !== 'https:') return false;
  const site = registrableDomain(target.hostname);
  return site === null
    ? url.hostname === target.hostname
    : site === registrableDomain(url.hostname);
};

/** The cookies of a `Cookie` header, for the site of `target`. */
export const cookiesFromHeader = (
  header: string,
  target: URL,
): SeedCookie[] => {
  const site = registrableDomain(target.hostname);
  return header
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.includes('='))
    .map((pair) => {
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      // Browsers only accept a __Host- cookie without a domain.
      const hostOnly = site === null || name.startsWith('__Host-');
      return {
        name,
        value: pair.slice(eq + 1).trim(),
        // A leading dot includes the subdomains.
        domain: hostOnly ? target.hostname : `.${site}`,
        path: '/',
        secure: target.protocol === 'https:',
      };
    });
};

/**
 * Adds `headers` to the page's requests to the site of `target`, and to no
 * others. Works on the browser's own interception, because it is asked again
 * for every redirect. Playwright's routes are not: they repeat the headers
 * wherever the redirect leads.
 */
export const sendHeadersToSite = async (
  context: BrowserContext,
  page: Page,
  headers: Record<string, string>,
  target: URL,
): Promise<void> => {
  const extra = Object.entries(headers);
  const values = new Map(extra.map(([k, v]) => [k.toLowerCase(), v]));
  const cdp = await context.newCDPSession(page);

  cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
    try {
      const trusted = mayReceiveCredentials(target, new URL(request.url));
      const own = Object.entries(request.headers).filter(([k, v]) => {
        const value = values.get(k.toLowerCase());
        // After a redirect, the request still has what the last one was given.
        return value === undefined || (!trusted && v !== value);
      });
      await cdp.send('Fetch.continueRequest', {
        requestId,
        headers: [...own, ...(trusted ? extra : [])].map(([name, value]) => ({
          name,
          value: String(value),
        })),
      });
    } catch {
      // The page may be gone. If not, a request must neither hang nor go out
      // without its headers, for example because Chromium refuses one of them.
      await cdp
        .send('Fetch.failRequest', { requestId, errorReason: 'Failed' })
        .catch(() => {});
    }
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
};

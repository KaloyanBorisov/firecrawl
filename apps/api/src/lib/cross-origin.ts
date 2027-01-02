import cors from "cors";
import type { RequestHandler } from "express";
import { isIP } from "node:net";

/** Names that no stranger can point at this server through public DNS. */
function isLocalName(hostname: string): boolean {
  return (
    !hostname.includes(".") || isIP(hostname.replaceAll(/^\[|\]$/g, "")) !== 0
  );
}

/**
 * Whether the page comes from this API itself, such as the queue UI. A domain
 * name is not enough: its owner could make it resolve to this server, and the
 * browser would then see the page and the API as the same origin.
 */
function isOwnPage(origin: string, host: string | undefined): boolean {
  if (!URL.canParse(origin)) {
    return false;
  }
  const page = new URL(origin);
  return page.host === host?.toLowerCase() && isLocalName(page.hostname);
}

/**
 * Keeps web pages from using the API through a visitor's browser, unless their
 * origin is in `allowedOrigins` ("*" allows all). By default the API accepts
 * every caller, so a page could otherwise scrape with the visitor's saved
 * logins and read the result.
 *
 * Refuses the request instead of only leaving out the CORS headers, because
 * browsers send simple requests, such as a form, without asking first. Other
 * programs send no Origin header and are not affected.
 */
export function crossOriginPolicy(
  allowedOrigins: ReadonlyArray<string>,
): RequestHandler {
  const allowAll = allowedOrigins.includes("*");
  const allowed = new Set(
    allowedOrigins.map(origin => origin.toLowerCase().replace(/\/$/, "")),
  );
  const allow = cors(allowAll ? {} : { origin: true });

  return (req, res, next) => {
    const { origin, host } = req.headers;
    if (allowAll || origin === undefined || allowed.has(origin.toLowerCase())) {
      allow(req, res, next);
      return;
    }
    if (isOwnPage(origin, host)) {
      next();
      return;
    }
    res.status(403).json({
      success: false,
      error:
        "Web pages from this origin may not use the API. To allow one, add its origin to CORS_ALLOWED_ORIGINS.",
    });
  };
}

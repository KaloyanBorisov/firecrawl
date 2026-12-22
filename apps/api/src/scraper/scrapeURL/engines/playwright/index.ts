import { z } from "zod";
import { config } from "../../../../config";
import type { EngineScrapeResult } from "..";
import type { Meta } from "../..";
import { robustFetch } from "../../lib/fetch";
import { getInnerJson } from "@mendable/firecrawl-rs";
import {
  isDirectMarkdownContentType,
  withMarkdownNegotiationHeaders,
} from "../../lib/markdownOptions";
import { ActionError } from "../../error";

// Action types the self-hosted playwright-service can run. screenshot and pdf
// still need Fire Engine.
const PLAYWRIGHT_SUPPORTED_ACTIONS = new Set<string>([
  "wait",
  "scroll",
  "click",
  "write",
  "press",
  "scrape",
  "executeJavascript",
]);

export async function scrapeURLWithPlaywright(
  meta: Meta,
): Promise<EngineScrapeResult> {
  const microserviceUrl = config.PLAYWRIGHT_MICROSERVICE_URL;
  if (!microserviceUrl) {
    throw new Error("PLAYWRIGHT_MICROSERVICE_URL is not configured");
  }

  const actions = meta.options.actions ?? [];
  const unsupported = actions.find(
    a => !PLAYWRIGHT_SUPPORTED_ACTIONS.has(a.type),
  );
  if (unsupported) {
    throw new ActionError(
      `UNSUPPORTED_ACTION_${unsupported.type.toUpperCase()}: the "${unsupported.type}" action requires Fire Engine; playwright supports ${[...PLAYWRIGHT_SUPPORTED_ACTIONS].join(", ")}`,
    );
  }

  const waitAfterLoad =
    typeof meta.options.waitFor === "number" ? meta.options.waitFor : 0;
  const checkSelector =
    typeof meta.options.waitFor === "string" ? meta.options.waitFor : undefined;

  const response = await robustFetch({
    url: microserviceUrl,
    headers: {
      "Content-Type": "application/json",
    },
    body: {
      url: meta.rewrittenUrl ?? meta.url,
      wait_after_load: waitAfterLoad,
      check_selector: checkSelector,
      // Without a timeout from the caller, allow what the waterfall allows
      // this engine. The service's own default is much shorter.
      timeout: meta.abort.scrapeTimeout() ?? playwrightMaxReasonableTime(meta),
      headers: withMarkdownNegotiationHeaders(
        meta.options.headers,
        meta.options.formats,
      ),
      skip_tls_verification: meta.options.skipTlsVerification,
      ...(actions.length > 0 && { actions }),
      // Self-host persistent login profile (storageState on the service).
      ...(meta.options.profile && {
        profile: {
          name: meta.options.profile.name,
          saveChanges: meta.options.profile.saveChanges,
        },
      }),
    },
    method: "POST",
    logger: meta.logger.child("scrapeURLWithPlaywright/robustFetch"),
    schema: z.object({
      content: z.string(),
      pageStatusCode: z.number(),
      pageError: z.string().optional(),
      contentType: z.string().optional(),
      etag: z.string().optional(),
      // Optional: older playwright-service builds don't send it.
      url: z.string().optional(),
      actions: z
        .object({
          scrapes: z.array(z.object({ url: z.string(), html: z.string() })),
          javascriptReturns: z.array(
            z.object({ type: z.string(), value: z.unknown() }),
          ),
        })
        .optional(),
      actionError: z
        .object({ index: z.number(), type: z.string(), message: z.string() })
        .optional(),
      selectorError: z
        .object({ selector: z.string(), message: z.string() })
        .optional(),
    }),
    mock: meta.mock,
    abort: meta.abort.asSignal(),
  });

  if (response.actionError) {
    throw new ActionError(
      `PLAYWRIGHT_ACTION_FAILED: ${response.actionError.message}`,
    );
  }

  if (response.selectorError) {
    throw new ActionError(
      `WAIT_FOR_SELECTOR_FAILED: ${response.selectorError.message}`,
    );
  }

  const isDirectMarkdown = isDirectMarkdownContentType(response.contentType);
  if (response.contentType?.includes("application/json")) {
    response.content = await getInnerJson(response.content);
  } else if (
    isDirectMarkdown &&
    looksLikeChromiumPreWrapper(response.content)
  ) {
    response.content = await getInnerJson(response.content);
  }

  return {
    // The landed URL reported by the service. Redirect threat and blocklist
    // re-checks compare it against the requested URL. Falls back to the
    // requested URL for older services or a non-http(s) value (about:blank).
    url: landedHttpUrl(response.url) ?? meta.rewrittenUrl ?? meta.url,
    html: response.content,
    markdown: isDirectMarkdown ? response.content : undefined,
    statusCode: response.pageStatusCode,
    error: response.pageError,
    contentType: response.contentType,
    etag: response.etag?.trim() || undefined,
    ...(response.actions && {
      actions: {
        screenshots: [],
        scrapes: response.actions.scrapes,
        javascriptReturns: response.actions.javascriptReturns,
        pdfs: [],
      },
    }),

    proxyUsed: "basic",
  };
}

function looksLikeChromiumPreWrapper(content: string): boolean {
  const trimmed = content.trim();
  const head = trimmed.slice(0, 512).toLowerCase();
  const tail = trimmed.slice(-256).toLowerCase();
  return (
    head.startsWith("<html") &&
    head.includes('<meta name="color-scheme" content="light dark">') &&
    head.includes("<body") &&
    head.includes("<pre") &&
    tail.includes("</pre>") &&
    tail.endsWith("</html>")
  );
}

function landedHttpUrl(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

export function playwrightMaxReasonableTime(meta: Meta): number {
  const waitMs =
    typeof meta.options.waitFor === "string"
      ? 10_000
      : (meta.options.waitFor ?? 0);
  // Budget explicit waits, plus a few seconds per other action for the
  // post-action network settle (scroll/click/press wait up to 3s each).
  const actionMs = (meta.options.actions ?? []).reduce(
    (acc, a) => acc + (a.type === "wait" ? (a.milliseconds ?? 1000) : 3000),
    0,
  );
  return waitMs + actionMs + 30_000;
}

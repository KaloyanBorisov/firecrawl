import axios from "axios";
import { config } from "../../config";
import type { SearchV2Response, WebSearchResult } from "../../lib/entities";
import { logger } from "../../lib/logger";

interface SearchOptions {
  tbs?: string;
  filter?: string;
  lang?: string;
  country?: string;
  location?: string;
  safe?: boolean;
  num_results: number;
  page?: number;
}

interface SearxngApiResult {
  url: string;
  title: string;
  content: string;
}

interface SearxngApiResponse {
  results?: Array<SearxngApiResult>;
}

interface SearxngParams {
  q: string;
  language: string;
  engines: string;
  categories: string;
  pageno: number;
  format: string;
  safesearch?: number;
  time_range?: string;
}

// Firecrawl accepts Google-style tbs values ("qdr:d", "qdr:w", ...) and bare
// "d"/"w"/"m"/"y". SearXNG only knows day/week/month/year, so the past hour is
// widened to a day; custom date ranges are not supported and are ignored.
const TIME_RANGES = new Map([
  ["h", "day"],
  ["d", "day"],
  ["w", "week"],
  ["m", "month"],
  ["y", "year"],
]);

export function tbsToTimeRange(tbs?: string): string | undefined {
  if (!tbs) {
    return undefined;
  }
  const match = /(?:^|qdr:)([hdwmy])(?:$|[\d,])/.exec(tbs.trim());
  return match ? TIME_RANGES.get(match[1]) : undefined;
}

// Bing answers Hebrew/Arabic (right-to-left script) queries with unrelated
// pages (microsoft.com, US retail sites), so leave it out for those queries.
const RTL_SCRIPT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const RTL_UNRELIABLE_ENGINES = new Set(["bing"]);

export function enginesForQuery(q: string, engines?: string): string {
  if (!engines || !RTL_SCRIPT.test(q)) {
    return engines ?? "";
  }
  const kept = engines
    .split(",")
    .map(e => e.trim())
    .filter(e => e && !RTL_UNRELIABLE_ENGINES.has(e.toLowerCase()));
  return kept.length > 0 ? kept.join(",") : engines;
}

export async function searxng_search(
  q: string,
  options: SearchOptions,
): Promise<SearchV2Response> {
  const resultsPerPage = 20;
  const requestedResults = Math.max(options.num_results, 0);
  const startPage = options.page ?? 1;

  const url = config.SEARXNG_ENDPOINT;
  if (!url) {
    return {};
  }
  const cleanedUrl = url.endsWith("/") ? url.slice(0, -1) : url;
  const finalUrl = cleanedUrl + "/search";

  const fetchPage = async (page: number): Promise<Array<WebSearchResult>> => {
    const params: SearxngParams = {
      q,
      // Firecrawl defaults lang to "en"; forcing that makes engines return
      // English pages for Hebrew/Arabic/Cyrillic queries. Let SearXNG detect
      // the query language unless the caller asked for another language.
      language: options.lang && options.lang !== "en" ? options.lang : "auto",
      // gl: options.country, //not possible with SearXNG
      // location: options.location, //not possible with SearXNG
      // num: options.num_results, //not possible with SearXNG
      engines: enginesForQuery(q, config.SEARXNG_ENGINES),
      categories: config.SEARXNG_CATEGORIES ?? "",
      pageno: page,
      format: "json",
    };
    if (options.safe) {
      // 2 = strict; omitted otherwise so the instance default applies
      params.safesearch = 2;
    }
    const timeRange = tbsToTimeRange(options.tbs);
    if (timeRange) {
      params.time_range = timeRange;
    }

    const response = await axios.get<SearxngApiResponse>(finalUrl, {
      headers: {
        "Content-Type": "application/json",
      },
      params,
      timeout: 15_000,
    });

    const data = response.data;

    if (data && Array.isArray(data.results)) {
      return data.results.map(a => ({
        url: a.url,
        title: a.title,
        description: a.content,
      }));
    }

    return [];
  };

  try {
    if (requestedResults === 0) {
      return {};
    }

    const pagesToFetch = Math.max(
      1,
      Math.ceil(requestedResults / resultsPerPage),
    );
    const webResults: Array<WebSearchResult> = [];
    const seen = new Set<string>();
    // Pages can overlap (the same URL from different engines/pages).
    const addPage = (pageResults: Array<WebSearchResult>) => {
      for (const r of pageResults) {
        if (!r.url || seen.has(r.url)) {
          continue;
        }
        seen.add(r.url);
        webResults.push(r);
      }
    };

    // The first page decides whether more are needed (and surfaces errors).
    const firstPage = await fetchPage(startPage);
    addPage(firstPage);

    if (
      firstPage.length > 0 &&
      webResults.length < requestedResults &&
      pagesToFetch > 1
    ) {
      // Fetch the remaining pages in parallel instead of one after another.
      // A failed later page only shortens the result list.
      const rest = await Promise.allSettled(
        Array.from({ length: pagesToFetch - 1 }, (_, i) =>
          fetchPage(startPage + 1 + i),
        ),
      );
      for (const page of rest) {
        // Keep page order; stop at the first empty or failed page.
        if (page.status !== "fulfilled" || page.value.length === 0) {
          break;
        }
        addPage(page.value);
        if (webResults.length >= requestedResults) {
          break;
        }
      }
    }

    return webResults.length > 0
      ? {
          web: webResults.slice(0, requestedResults),
        }
      : {};
  } catch (error: unknown) {
    // Let the caller decide: it falls back to DuckDuckGo and reports an error
    // only if every provider failed.
    logger.warn(`SearXNG search failed`, {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

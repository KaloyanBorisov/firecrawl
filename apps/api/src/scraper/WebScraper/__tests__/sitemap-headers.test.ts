import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../scrapeURL", () => ({ scrapeURL: vi.fn() }));

import { scrapeURL } from "../../scrapeURL";
import { getLinksFromSitemap } from "../sitemap";
import { logger } from "../../../lib/logger";

const XMLNS = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
const own = "https://example.com/posts.xml";
const theirs = "https://other.example/sitemap.xml";
const headers = { Authorization: "Bearer token" };

const fetchListedBy = async (listing: string) => {
  vi.mocked(scrapeURL).mockImplementation(async (_id, url) => ({
    success: true,
    document: {
      rawHtml:
        url === "https://example.com/sitemap.xml"
          ? listing
          : `<urlset ${XMLNS}></urlset>`,
      metadata: { statusCode: 200, proxyUsed: "basic" },
    },
  }));
  await getLinksFromSitemap(
    {
      sitemapUrl: "https://example.com/sitemap.xml",
      urlsHandler: () => {},
      zeroDataRetention: false,
      headers,
    },
    logger,
    "crawl-1",
    new Set(),
  );
  return Object.fromEntries(
    vi
      .mocked(scrapeURL)
      .mock.calls.map(([, url, options]) => [url, options.headers]),
  );
};

beforeEach(() => {
  vi.mocked(scrapeURL).mockReset();
});

describe("custom headers and listed sitemaps", () => {
  const expected = {
    "https://example.com/sitemap.xml": headers,
    [own]: headers,
    [theirs]: undefined,
  };

  it("keeps them from other hosts in a sitemap index", async () => {
    const entries = [own, theirs].map(
      url => `<sitemap><loc>${url}</loc></sitemap>`,
    );
    expect(
      await fetchListedBy(
        `<sitemapindex ${XMLNS}>${entries.join("")}</sitemapindex>`,
      ),
    ).toEqual(expected);
  });

  it("keeps them from other hosts in a list of pages", async () => {
    const entries = [own, theirs].map(url => `<url><loc>${url}</loc></url>`);
    expect(
      await fetchListedBy(`<urlset ${XMLNS}>${entries.join("")}</urlset>`),
    ).toEqual(expected);
  });
});

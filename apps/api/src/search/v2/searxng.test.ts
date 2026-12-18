/* oxlint-disable typescript/no-unsafe-type-assertion -- partial fixtures for mocked modules */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));

import axios from "axios";
import { config } from "../../config";
import { enginesForQuery, searxng_search, tbsToTimeRange } from "./searxng";

const get = vi.mocked(axios.get);

const page = (...urls: Array<string>) => ({
  data: { results: urls.map(url => ({ url, title: url, content: "text" })) },
});
const urls = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `https://${prefix}.example/${i}`);
const pageOf = (options: unknown) =>
  (options as { params: { pageno: number } }).params.pageno;
const paramsOf = (call: number) =>
  (get.mock.calls[call][1] as { params: object }).params;

beforeEach(() => {
  get.mockReset();
  config.SEARXNG_ENDPOINT = "http://searxng:8080/";
  config.SEARXNG_ENGINES = "google,bing,brave";
});

describe("tbsToTimeRange", () => {
  it.each([
    ["qdr:h", "day"],
    ["qdr:d", "day"],
    ["qdr:w", "week"],
    ["qdr:m", "month"],
    ["qdr:y", "year"],
    ["qdr:d3", "day"],
    ["sbd:1,qdr:w", "week"],
    ["w", "week"],
  ])("maps %s to %s", (tbs, range) => {
    expect(tbsToTimeRange(tbs)).toBe(range);
  });

  it.each([undefined, "", "cdr:1,cd_min:1/1/2026,cd_max:2/1/2026", "sbd:1"])(
    "ignores %s",
    tbs => {
      expect(tbsToTimeRange(tbs)).toBeUndefined();
    },
  );
});

describe("enginesForQuery", () => {
  it("leaves Bing out for right-to-left scripts only", () => {
    expect(enginesForQuery("חדשות היום", "google, Bing,brave")).toBe(
      "google,brave",
    );
    expect(enginesForQuery("أخبار", "google,bing")).toBe("google");
    expect(enginesForQuery("новини", "google,bing")).toBe("google,bing");
  });

  it("keeps Bing when it is the only engine, and allows no engines", () => {
    expect(enginesForQuery("חדשות", "bing")).toBe("bing");
    expect(enginesForQuery("חדשות", undefined)).toBe("");
  });
});

describe("searxng_search", () => {
  it("lets SearXNG detect the language unless another one is requested", async () => {
    get.mockResolvedValue(page("https://a.example/"));
    await searxng_search("новини", { num_results: 5, lang: "en" });
    await searxng_search("news", { num_results: 5, lang: "de" });
    expect(get.mock.calls[0][0]).toBe("http://searxng:8080/search");
    expect(paramsOf(0)).toMatchObject({ language: "auto" });
    expect(paramsOf(1)).toMatchObject({ language: "de" });
  });

  it("sends the time range, safe search and engine list", async () => {
    get.mockResolvedValue(page("https://a.example/"));
    await searxng_search("חדשות", {
      num_results: 5,
      tbs: "qdr:w",
      safe: true,
    });
    expect(paramsOf(0)).toMatchObject({
      time_range: "week",
      safesearch: 2,
      engines: "google,brave",
      format: "json",
    });
    await searxng_search("news", { num_results: 5 });
    expect(paramsOf(1)).not.toHaveProperty("time_range");
  });

  it("fetches later pages in parallel, keeps order and drops duplicates", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const pages = [
      urls("one", 20),
      ["https://one.example/0", ...urls("two", 19)],
      urls("three", 20),
    ];
    get.mockImplementation(async (_url, options) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      const n = pageOf(options);
      await new Promise(r => {
        setTimeout(r, n === 2 ? 20 : 5);
      });
      inFlight--;
      return page(...pages[n - 1]);
    });

    const { web } = await searxng_search("news", { num_results: 55 });
    expect(web!.map(r => r.url)).toEqual(
      [...pages[0], ...urls("two", 19), ...pages[2]].slice(0, 55),
    );
    expect(maxInFlight).toBe(2);
  });

  it("keeps the first page when a later page fails", async () => {
    get.mockImplementation(async (_url, options) => {
      if (pageOf(options) > 1) {
        throw new Error("engine down");
      }
      return page(...urls("one", 20));
    });
    const { web } = await searxng_search("news", { num_results: 40 });
    expect(web).toHaveLength(20);
  });

  it("throws when SearXNG is unreachable so the caller can fall back", async () => {
    get.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(searxng_search("news", { num_results: 5 })).rejects.toThrow(
      "ECONNREFUSED",
    );
  });
});

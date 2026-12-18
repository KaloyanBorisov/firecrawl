import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./searxng", () => ({ searxng_search: vi.fn() }));
vi.mock("./ddgsearch", () => ({ ddgSearch: vi.fn() }));

import { config } from "../../config";
import { logger } from "../../lib/logger";
import { createService, replaceService } from "../../service/service";
import { coreSearchProviders } from "../providers";
import { ddgSearch } from "./ddgsearch";
import { search } from "./index";
import { searxng_search } from "./searxng";

const searxng = vi.mocked(searxng_search);
const ddg = vi.mocked(ddgSearch);
const hit = (url: string) => ({ web: [{ url, title: url, description: "" }] });
const run = () => search({ query: "news", logger, tbs: "qdr:d" });

beforeEach(() => {
  searxng.mockReset();
  ddg.mockReset();
  config.SEARXNG_ENDPOINT = "http://searxng:8080";
  replaceService(
    createService(
      { modules: {}, extensions: [] },
      {
        core: { name: "core", searchProviders: coreSearchProviders },
        logger: { error: vi.fn() },
      },
    ),
  );
});

afterEach(() => {
  replaceService(undefined);
});

describe("self-hosted search fallback", () => {
  it("uses SearXNG first", async () => {
    searxng.mockResolvedValue(hit("https://searxng.example/"));
    expect((await run()).web![0].url).toBe("https://searxng.example/");
    expect(searxng.mock.calls[0][1]).toMatchObject({ tbs: "qdr:d" });
    expect(ddg).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => searxng.mockRejectedValue(new Error("down"))],
    ["is empty", () => searxng.mockResolvedValue({})],
  ])("falls back to DuckDuckGo when SearXNG %s", async (_name, arrange) => {
    arrange();
    ddg.mockResolvedValue(hit("https://ddg.example/"));
    expect((await run()).web![0].url).toBe("https://ddg.example/");
  });

  it("goes straight to DuckDuckGo without a SearXNG endpoint", async () => {
    config.SEARXNG_ENDPOINT = undefined;
    ddg.mockResolvedValue(hit("https://ddg.example/"));
    expect((await run()).web![0].url).toBe("https://ddg.example/");
    expect(searxng).not.toHaveBeenCalled();
  });

  it("reports every provider's reason when all of them fail", async () => {
    searxng.mockRejectedValue(new Error("ECONNREFUSED"));
    ddg.mockRejectedValue(new Error("anti-bot page"));
    await expect(run()).rejects.toMatchObject({
      code: "SEARCH_PROVIDERS_UNAVAILABLE",
      // What the /v2/search controller answers with.
      httpStatus: 503,
      message: expect.stringMatching(/ECONNREFUSED.*anti-bot page/),
    });
  });

  it("returns an empty result when a provider answered but found nothing", async () => {
    searxng.mockRejectedValue(new Error("down"));
    ddg.mockResolvedValue({});
    expect((await run()).web ?? []).toEqual([]);
  });
});

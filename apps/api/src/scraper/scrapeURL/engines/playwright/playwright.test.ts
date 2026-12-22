/* oxlint-disable typescript/no-unsafe-type-assertion, quality/no-chained-type-assertions -- partial fixtures for mocked modules */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { env } = vi.hoisted(() => {
  // Read when the engine list is built, at import time.
  process.env.PLAYWRIGHT_MICROSERVICE_URL = "http://playwright:3000/scrape";
  return { env: process.env };
});
vi.mock("../../lib/fetch", () => ({ robustFetch: vi.fn() }));

import type { z } from "zod";
import type { Meta } from "../..";
import { scrapeOptions } from "../../../../controllers/v2/types";
import { logger } from "../../../../lib/logger";
import { createService, replaceService } from "../../../../service/service";
import { buildFallbackList, coreEngines } from "..";
import { coreEngineFeatures } from "../metadata";
import { ActionError } from "../../error";
import { robustFetch } from "../../lib/fetch";
import { playwrightMaxReasonableTime, scrapeURLWithPlaywright } from ".";

const fetchMock = vi.mocked(robustFetch);

type Options = z.input<typeof scrapeOptions>;
const metaFor = (options: Options, flags: Array<string> = []) =>
  ({
    id: "test",
    url: "https://example.com",
    options: scrapeOptions.parse(options),
    internalOptions: { teamId: "self-host" },
    featureFlags: new Set(flags),
    logger,
    mock: null,
    abort: { scrapeTimeout: () => 30_000, asSignal: () => undefined },
  }) as unknown as Meta;

const sentBody = () =>
  fetchMock.mock.calls[0][0].body as {
    actions?: unknown;
    profile?: unknown;
    timeout?: unknown;
  };

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    content: "<p>hi</p>",
    pageStatusCode: 200,
    url: "https://example.com/",
  });
});

describe("playwright engine", () => {
  it("forwards actions and the login profile to the service", async () => {
    const actions = [
      { type: "scroll" as const, direction: "down" as const },
      { type: "wait" as const, milliseconds: 500 },
    ];
    await scrapeURLWithPlaywright(
      metaFor({ actions, profile: { name: "site", saveChanges: false } }),
    );
    expect(fetchMock.mock.calls[0][0].url).toBe(
      env.PLAYWRIGHT_MICROSERVICE_URL,
    );
    expect(sentBody().actions).toMatchObject(actions);
    expect(sentBody().profile).toEqual({ name: "site", saveChanges: false });
  });

  it("sends neither field for a plain scrape", async () => {
    await scrapeURLWithPlaywright(metaFor({}));
    expect(sentBody()).not.toHaveProperty("actions");
    expect(sentBody()).not.toHaveProperty("profile");
  });

  it("returns action results in the public shape", async () => {
    const scrapes = [{ url: "https://example.com/", html: "<p>mid</p>" }];
    const javascriptReturns = [{ type: "string", value: "x" }];
    fetchMock.mockResolvedValue({
      content: "<p>hi</p>",
      pageStatusCode: 200,
      actions: { scrapes, javascriptReturns },
    });
    const result = await scrapeURLWithPlaywright(
      metaFor({ actions: [{ type: "scrape" }] }),
    );
    expect(result.actions).toEqual({
      screenshots: [],
      scrapes,
      javascriptReturns,
      pdfs: [],
    });
  });

  it("refuses Fire Engine only actions without calling the service", async () => {
    await expect(
      scrapeURLWithPlaywright(metaFor({ actions: [{ type: "screenshot" }] })),
    ).rejects.toThrow(/UNSUPPORTED_ACTION_SCREENSHOT/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a failed action as an action error", async () => {
    fetchMock.mockResolvedValue({
      content: "",
      pageStatusCode: 200,
      actionError: { index: 0, type: "click", message: "no such element" },
    });
    const run = scrapeURLWithPlaywright(
      metaFor({ actions: [{ type: "click", selector: "#x" }] }),
    );
    await expect(run).rejects.toBeInstanceOf(ActionError);
    await expect(run).rejects.toThrow(/no such element/);
  });

  it("names the missing waitFor selector in the error", async () => {
    fetchMock.mockResolvedValue({
      content: "",
      pageStatusCode: 200,
      selectorError: { selector: "#x", message: 'selector "#x" is missing' },
    });
    const run = scrapeURLWithPlaywright(metaFor({ waitFor: "#x" }));
    await expect(run).rejects.toBeInstanceOf(ActionError);
    await expect(run).rejects.toThrow(/WAIT_FOR_SELECTOR_FAILED.*"#x"/);
  });

  it("always sends a timeout, using the engine's budget when the caller set none", async () => {
    await scrapeURLWithPlaywright(metaFor({}));
    expect(sentBody().timeout).toBe(30_000);

    fetchMock.mockClear();
    const meta = metaFor({ waitFor: "#x" });
    meta.abort.scrapeTimeout = () => undefined;
    await scrapeURLWithPlaywright(meta);
    expect(sentBody().timeout).toBe(40_000);
  });

  it("budgets time for waits and actions", () => {
    expect(playwrightMaxReasonableTime(metaFor({}))).toBe(30_000);
    expect(
      playwrightMaxReasonableTime(
        metaFor({
          waitFor: 1000,
          actions: [{ type: "wait", milliseconds: 2000 }, { type: "scroll" }],
        }),
      ),
    ).toBe(36_000);
  });
});

const engines = async (options: Options, flags: Array<string> = []) =>
  (await buildFallbackList(metaFor(options, flags))).map(x => x.engine);

describe("engine selection without Fire Engine", () => {
  beforeEach(() => {
    replaceService(
      createService(
        { modules: {}, extensions: [] },
        {
          core: {
            name: "core",
            engines: coreEngines,
            engineFeatures: coreEngineFeatures,
          },
          logger: { error: vi.fn() },
        },
      ),
    );
  });

  afterEach(() => {
    replaceService(undefined);
  });

  it("runs actions on playwright only", async () => {
    const list = await buildFallbackList(
      metaFor({ actions: [{ type: "scroll" }] }, ["actions"]),
    );
    expect(list[0].engine).toBe("playwright");
    expect(list[0].unsupportedFeatures.has("actions")).toBe(false);
  });

  it("never falls back to an engine that cannot wait for the selector", async () => {
    // skipTlsVerification is on by default and fetch supports it.
    const flags = ["waitFor", "waitForSelector", "skipTlsVerification"];
    expect(await engines({ waitFor: "#x" }, flags)).toEqual(["playwright"]);
    expect(await engines({ waitFor: "#x" }, [...flags, "pdf"])).toEqual([
      "pdf",
    ]);
  });

  it("uses playwright for a login profile and never falls back to an anonymous fetch", async () => {
    expect(await engines({ profile: { name: "site" } })).toEqual([
      "playwright",
    ]);
    expect(await engines({})).toContain("fetch");
  });
});

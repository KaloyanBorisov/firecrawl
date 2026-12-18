import { describe, expect, it } from "vitest";
import type { ScrapeRequestInput } from "./types";
import { scrapeOptions, scrapeRequestSchema } from "./types";

const request = (options: Partial<ScrapeRequestInput>) =>
  scrapeRequestSchema.parse({ url: "https://example.com", ...options })
    .skipTlsVerification;

// Fork default: skip TLS verification unless the request carries headers or
// actions (which may hold credentials) or sets the option itself.
describe("skipTlsVerification default", () => {
  it("skips verification for plain requests", () => {
    expect(request({})).toBe(true);
    expect(request({ headers: {}, actions: [] })).toBe(true);
    expect(scrapeOptions.parse({}).skipTlsVerification).toBe(true);
  });

  it("verifies when the request sends headers or actions", () => {
    expect(request({ headers: { Authorization: "Bearer x" } })).toBe(false);
    expect(request({ actions: [{ type: "scroll" }] })).toBe(false);
  });

  it("respects an explicit value", () => {
    expect(request({ skipTlsVerification: false })).toBe(false);
    expect(
      request({ skipTlsVerification: true, headers: { Cookie: "a=b" } }),
    ).toBe(true);
  });
});

describe("options this fork accepts on top of upstream", () => {
  it("accepts the cache options official SDKs always send", () => {
    const cache = { maxAge: 14_400_000, minAge: 0, storeInCache: true };
    expect(scrapeOptions.parse(cache)).toMatchObject(cache);
  });

  it("accepts a login profile and saves changes by default", () => {
    expect(scrapeOptions.parse({ profile: { name: "site" } }).profile).toEqual({
      name: "site",
      saveChanges: true,
    });
  });

  it.each(["../x", "..", "A", "", "a/b", "a".repeat(65)])(
    "rejects the profile name %j",
    name => {
      expect(scrapeOptions.safeParse({ profile: { name } }).success).toBe(
        false,
      );
    },
  );
});

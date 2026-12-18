import { describe, expect, it } from "vitest";
import { scrapeOptions, scrapeRequestSchema } from "./types";

// Fork default: skip TLS verification unless the request carries headers or
// actions (which may hold credentials) or sets the option itself.
describe("skipTlsVerification default", () => {
  const request = (options: object) =>
    scrapeRequestSchema.parse({ url: "https://example.com", ...options })
      .skipTlsVerification;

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

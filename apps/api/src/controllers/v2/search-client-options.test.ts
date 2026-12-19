import { describe, expect, it } from "vitest";
import { parseSearchRequestBody } from "./search";

// The CLI and the MCP server send options only the hosted API supports.
describe("parseSearchRequestBody on self-host", () => {
  it("ignores hosted-only options next to a web search", () => {
    const parsed = parseSearchRequestBody({
      query: "firecrawl",
      sources: ["web", { type: "alexandria" }],
      domainTools: false,
      toolDetail: "compact",
      highlights: true,
      lane: "instant",
      objective: "find the docs",
    });
    expect(parsed).toMatchObject({
      query: "firecrawl",
      sources: [{ type: "web" }],
    });
    for (const key of ["domainTools", "toolDetail", "highlights", "lane"]) {
      expect(parsed).not.toHaveProperty(key);
    }
  });

  it.each([
    ["an unknown option", { unknownField: true }],
    ["a data retention mode", { enterprise: ["zdr"] }],
    ["an Alexandria-only search", { sources: ["alexandria"] }],
  ])("still rejects %s", (_name, extra) => {
    expect(() =>
      parseSearchRequestBody({ query: "firecrawl", ...extra }),
    ).toThrow();
  });
});

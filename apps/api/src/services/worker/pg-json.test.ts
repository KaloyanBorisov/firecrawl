import { describe, expect, it } from "vitest";
import { stripNul, toPgJson } from "./pg-json";

describe("toPgJson", () => {
  it("leaves clean values byte-identical to JSON.stringify", () => {
    const value = {
      text: "tabs\tand\nnewlines 😀",
      date: new Date(0),
      list: [1, null, { a: true }],
      literal: String.raw`the text \u0000 is not a NUL`,
    };
    expect(toPgJson(value)).toBe(JSON.stringify(value));
  });

  it("removes NUL from nested values and keys", () => {
    const value = { markdown: "a\u0000b", list: ["\u0000c", { "k\u0000": 1 }] };
    expect(toPgJson(value)).toBe('{"markdown":"ab","list":["c",{"k":1}]}');
  });

  it("keeps dates when another value needs cleaning", () => {
    expect(toPgJson({ date: new Date(0), text: "\u0000" })).toBe(
      '{"date":"1970-01-01T00:00:00.000Z","text":""}',
    );
  });

  it("replaces an emoji cut in half", () => {
    expect(toPgJson({ text: "😀".slice(0, 1) })).toBe('{"text":"\uFFFD"}');
  });

  it("keeps null and undefined as SQL NULL", () => {
    expect(toPgJson(null)).toBeNull();
    expect(toPgJson(undefined)).toBeNull();
  });
});

describe("stripNul", () => {
  it("removes NUL from a failure reason", () => {
    expect(stripNul("bad\u0000page")).toBe("badpage");
  });
});

import { describe, expect, it } from "vitest";
import { compact, serializeResult, toListResult } from "../src/format.js";

describe("format", () => {
  it("compact drops empty values recursively", () => {
    expect(compact({ a: null, b: "", c: [], d: {}, e: { f: null }, g: 0, h: false, i: [1, null] })).toEqual({ g: 0, h: false, i: [1] });
  });

  it("toListResult reads a DRF page", () => {
    const r = toListResult({ count: 41, next: "x", results: [{ id: 1, name: "a", extra: "b" }] }, 2, 20, ["id", "name"]);
    expect(r).toEqual({ page: 2, pageSize: 20, totalItems: 41, totalPages: 3, hasMore: true, items: [{ id: 1, name: "a" }] });
  });

  it("serializeResult trims items to fit and says so", () => {
    const data = { page: 1, items: Array.from({ length: 100 }, (_, i) => ({ id: i, label: "x".repeat(50) })) };
    const text = serializeResult(data, 2000);
    expect(text.length).toBeLessThanOrEqual(2000);
    const parsed = JSON.parse(text);
    expect(parsed.itemsOmitted).toBeGreaterThan(0);
    expect(parsed.note).toMatch(/only the first/);
  });
});

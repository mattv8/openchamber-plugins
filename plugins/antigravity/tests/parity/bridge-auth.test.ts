import { describe, expect, test } from "bun:test";
import { authorized } from "../../src/plugin/bridge/auth.js";

describe("bridge authorization", () => {
  test("requires the exact current bearer token", () => {
    expect(authorized(null, "secret", true)).toBe(false);
    expect(authorized("Bearer foreign", "secret", true)).toBe(false);
    expect(authorized("Bearer secret", "secret", false)).toBe(false);
    expect(authorized("Bearer secret", "secret", true)).toBe(true);
  });
});

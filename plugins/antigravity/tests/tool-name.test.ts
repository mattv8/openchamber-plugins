import { describe, expect, test } from "bun:test";
import { normalizeToolName } from "../src/plugin/tool-name.js";

describe("normalizeToolName", () => {
  test("uses the fallback when name and kind are missing", () => {
    expect(normalizeToolName({})).toBe("tool");
  });
  test("uses kind when name is missing", () => {
    expect(normalizeToolName({ kind: "read" })).toBe("read");
  });
  test("keeps valid names", () => {
    expect(normalizeToolName({ name: "a.B_c:d-e" })).toBe("a.B_c:d-e");
  });
  test("replaces invalid runs and trims underscores", () => {
    expect(normalizeToolName({ name: " !read / file! " })).toBe("read_file");
  });
  test("falls back when the name contains only invalid characters", () => {
    expect(normalizeToolName({ name: "! /" })).toBe("tool");
  });
  test("caps names at 128 characters", () => {
    expect(normalizeToolName({ name: "a".repeat(129) })).toBe("a".repeat(128));
  });
});

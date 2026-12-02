import { expect, test } from "bun:test";
import { toolNameForKind } from "../src/plugin/tool-name.js";

test("maps ACP kinds to fixed tool names", () => {
  for (const kind of ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]) {
    expect(toolNameForKind(kind)).toBe(`antigravity_${kind}`);
  }
  expect(toolNameForKind(undefined)).toBe("antigravity_other");
  expect(toolNameForKind("unexpected")).toBe("antigravity_other");
});

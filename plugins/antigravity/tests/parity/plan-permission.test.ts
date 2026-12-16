import { expect, test } from "bun:test";
import { allowsTodos } from "../../src/plugin/permission/policy.js";

test("a plan can update Tasks only with an effective allow for todowrite on *", () => {
  const allow = { action: "*", resource: "*", effect: "allow" } as const;
  const ask = { action: "todo*", resource: "*", effect: "ask" } as const;
  expect(allowsTodos([])).toBe(false);
  expect(allowsTodos([allow])).toBe(true);
  expect(allowsTodos([allow, ask])).toBe(false);
  expect(allowsTodos([allow, { ...ask, effect: "deny" }])).toBe(false);
  expect(allowsTodos([{ ...allow, resource: "notes" }])).toBe(false);
  expect(allowsTodos([ask, { ...allow, action: "todowrite" }])).toBe(true);
});

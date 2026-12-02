import { expect, test } from "bun:test";
import { CONTEXT_LIMIT, groupModels, parseCachedModels, resolveSlug, toModelInfo } from "../src/plugin/catalog.js";

test("groups effort variants and preserves other names and duplicates", () => {
  const models = [
    ...["High", "XHigh", "Medium", "Low"].map((effort) => ({ name: `Gemini 4 Neon (${effort})`, slug: `neon-${effort.toLowerCase()}` })),
    ...["Neon", "Carbon", "Argon"].map((name) => ({ name: `Orchestrator (${name})`, slug: `orchestrator-${name.toLowerCase()}` })),
    { name: "Plain", slug: "plain" }, { name: "Special (Thinking)", slug: "special" },
    { name: "Gemini 4 Neon (High)", slug: "other-high" },
  ];
  const groups = groupModels(models);
  expect(groups[0]?.variants.map((variant) => variant.id)).toEqual(["low", "medium", "high", "xhigh"]);
  expect(groups.slice(1, 4).map((group) => group.name)).toEqual(["Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)"]);
  expect(groups[5]?.id).toBe("special");
  expect(toModelInfo(groups[0]!).variants).toHaveLength(4);
  expect(toModelInfo(groups[0]!).limit.context).toBe(CONTEXT_LIMIT);
  expect(CONTEXT_LIMIT).toBe(1_000_000_000);
  expect(toModelInfo(groups[1]!).variants).toEqual([]);
  expect(resolveSlug(groups, "neon", { slug: "neon-low", effort: "high" })).toBe("neon-low");
  expect(resolveSlug(groups, "neon", { effort: "medium" })).toBe("neon-medium");
  expect(resolveSlug(groups, "neon", undefined)).toBe("neon-high");
  expect(resolveSlug(groups, "missing", undefined)).toBeUndefined();
  expect(parseCachedModels([{ slug: "a" }])).toEqual([]);
  expect(parseCachedModels(null)).toEqual([]);
  const duplicate = groupModels([{ name: "X (High)", slug: "x-high" }, { name: "X (HIGH)", slug: "x-HIGH" }]);
  expect(duplicate).toHaveLength(2);
});

test("plain model IDs do not collide with effort groups in either order", () => {
  const plain = { slug: "x", name: "X" };
  const effort = { slug: "x-high", name: "X (High)" };
  for (const models of [[plain, effort], [effort, plain]]) {
    const groups = groupModels(models);
    expect(groups.map((group) => group.id)).toEqual(models.map((model) => model.slug));
    expect(resolveSlug(groups, "x", undefined)).toBe("x");
    expect(resolveSlug(groups, "x-high", undefined)).toBe("x-high");
  }
});

test("duplicate slugs are ignored, keeping the first entry", () => {
  const groups = groupModels([
    { slug: "plain", name: "First" }, { slug: "plain", name: "Second" },
    { slug: "x-high", name: "X (High)" }, { slug: "x-high", name: "Duplicate (High)" },
    { slug: "x-low", name: "X (Low)" }, { slug: "x-low", name: "Duplicate (Low)" },
  ]);
  expect(groups.map((group) => group.id)).toEqual(["plain", "x"]);
  expect(groups[0]?.variants[0]?.name).toBe("First");
  expect(groups[1]?.variants.map((variant) => variant.name)).toEqual(["X (Low)", "X (High)"]);
});

test("groups the 20-model catalog", () => {
  const families = ["Neon", "Carbon", "Hydrogen"].flatMap((name) =>
    (name === "Carbon" ? ["Medium", "High", "Low"] : ["High", "XHigh", "Medium", "Low"]).map((effort) => ({ name: `Gemini 4 ${name} (${effort})`, slug: `gemini-4-${name.toLowerCase()}-${effort.toLowerCase()}` })));
  const claude = ["Opus", "Sonnet"].flatMap((name) =>
    ["Low", "Medium", "High"].map((effort) => ({ name: `Claude ${name} 5.5 (${effort})`, slug: `claude-${name.toLowerCase()}-5-5-${effort.toLowerCase()}` })));
  const orchestrators = ["Neon", "Carbon", "Argon"].map((name) => ({ name: `Orchestrator (${name})`, slug: name === "Carbon" ? "gemini-pro-orchestrator" : `gemini-pro-orchestrator-${name.toLowerCase()}` }));
  const groups = groupModels([...families, ...orchestrators, ...claude]);
  expect(groups[0]?.variants).toHaveLength(4);
  expect(groups.filter((group) => group.name.startsWith("Orchestrator"))).toHaveLength(3);
});

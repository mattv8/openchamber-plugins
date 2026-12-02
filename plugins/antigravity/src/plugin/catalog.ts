import type { ModelInfo } from "./host.js";
import type { AgentModel } from "./types.js";

export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Google Antigravity";
export const SDK_PACKAGE = "@openchamber-plugin/antigravity";
export const PROVIDER_PACKAGE = `aisdk:${SDK_PACKAGE}`;
// OpenCode compacts near the declared window but cannot shrink the agent's context, so keep that window out of reach.
export const CONTEXT_LIMIT = 1_000_000_000;
export const OUTPUT_LIMIT = 65_536;

export interface ModelVariant { readonly id: string; readonly slug: string; readonly name: string }
export interface ModelGroup { readonly id: string; readonly name: string; readonly variants: readonly ModelVariant[] }

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "thinking"];

export function groupModels(models: readonly AgentModel[]): ModelGroup[] {
  const groups: { id: string; name: string; variants: ModelVariant[] }[] = [];
  const slugs = new Set(models.map((model) => model.slug));
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.slug)) continue;
    seen.add(model.slug);
    const match = /^(.*?)\s*\((minimal|low|medium|high|xhigh|max|thinking)\)\s*$/i.exec(model.name);
    const effort = match?.[2]?.toLowerCase();
    const suffix = `-${effort}`;
    const base = effort && model.slug.toLowerCase().endsWith(suffix) ? model.slug.slice(0, -suffix.length) : model.slug;
    const id = base !== model.slug && slugs.has(base) ? model.slug : base;
    const variant = { id: effort ?? "default", slug: model.slug, name: model.name };
    const group = effort ? groups.find((item) => item.id === id && item.variants.every((item) => item.id !== "default")) : undefined;
    if (group && !group.variants.some((item) => item.id === variant.id)) {
      group.variants.push(variant);
    } else {
      groups.push({ id: group ? model.slug : id, name: match?.[1]?.trim() ?? model.name, variants: [variant] });
    }
  }
  for (const group of groups) {
    group.variants.sort((left, right) => EFFORT_ORDER.indexOf(left.id) - EFFORT_ORDER.indexOf(right.id));
  }
  return groups;
}

export function toModelInfo(group: ModelGroup): ModelInfo {
  const only = group.variants.length === 1 ? group.variants[0] : undefined;
  return {
    id: group.id, modelID: group.id, providerID: PROVIDER_ID, name: only?.name ?? group.name,
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: only ? [] : group.variants.map((variant) => ({ id: variant.id, settings: { effort: variant.id, slug: variant.slug } })),
    time: { released: 0 }, cost: [], status: "active", enabled: true,
    limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT },
  };
}

export function resolveSlug(groups: readonly ModelGroup[], modelID: string, settings: { slug?: string; effort?: string } | undefined): string | undefined {
  const group = groups.find((item) => item.id === modelID);
  if (!group) return undefined;
  if (group.variants.length === 1) return group.variants[0]?.slug;
  return (group.variants.find((item) => item.slug === settings?.slug)
    ?? group.variants.find((item) => item.id === settings?.effort)
    ?? group.variants.find((item) => item.id === "high")
    ?? group.variants.find((item) => item.id === "medium")
    ?? group.variants[0])?.slug;
}

export function parseCachedModels(value: unknown): AgentModel[] {
  if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === "object" && item !== null
    && "slug" in item && typeof item.slug === "string" && "name" in item && typeof item.name === "string")) return [];
  return value.map((item: AgentModel) => ({ slug: item.slug, name: item.name }));
}

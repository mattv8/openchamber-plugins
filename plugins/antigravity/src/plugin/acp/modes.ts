type Send = (method: "session/set_config_option" | "session/set_mode", params: Record<string, string>) => Promise<unknown>;
type Choice = { id: string; name: string };
type Selector = { kind: "modern" | "legacy"; id: string; current: string | undefined; choices: Choice[] };

export class ModeLost extends Error {
  constructor() {
    super("The ACP mode selector is no longer available");
    this.name = "ModeLost";
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function choices(value: unknown, key: "id" | "value"): Choice[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const item = object(entry);
    if (!item) return [];
    if (Array.isArray(item.options)) return choices(item.options, key);
    const id = item[key];
    return typeof id === "string" && typeof item.name === "string" ? [{ id, name: item.name }] : [];
  });
}

function modern(value: unknown): Selector | undefined {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    const option = object(entry);
    if (option?.category !== "mode" || option.type !== "select" || typeof option.id !== "string" || typeof option.currentValue !== "string") continue;
    const available = choices(option.options, "value");
    if (available.length) return { kind: "modern", id: option.id, current: option.currentValue, choices: available };
  }
}

function legacy(value: unknown): Selector | undefined {
  const modes = object(value);
  if (typeof modes?.currentModeId !== "string") return;
  const available = choices(modes.availableModes, "id");
  if (available.length) return { kind: "legacy", id: "", current: modes.currentModeId, choices: available };
}

export function createModes(response: unknown, previouslyAdvertised = false): {
  readonly advertised: boolean;
  update(update: unknown): void;
  select(agent: string, send: Send, readOnly?: boolean): Promise<void>;
} {
  const initial = object(response);
  let selector = modern(initial?.configOptions) ?? legacy(initial?.modes);
  let advertised = previouslyAdvertised || Boolean(selector);
  let revision = 0;
  let pending = 0;

  return {
    get advertised() { return advertised; },
    update(update) {
      const event = object(update);
      if (event?.sessionUpdate === "config_option_update") {
        selector = modern(event.configOptions);
        advertised ||= Boolean(selector);
        revision++;
      } else if (event?.sessionUpdate === "current_mode_update" && selector?.kind === "legacy") {
        if (typeof event.currentModeId !== "string") return;
        selector = { ...selector, current: event.currentModeId };
        revision++;
      }
    },
    async select(agent, send, readOnly = false) {
      if (!selector) {
        if (advertised) throw new ModeLost();
        return;
      }
      const desired = readOnly || agent.toLowerCase() === "plan" ? "plan" : "default";
      const target = selector.choices.find((choice) => choice.id.toLowerCase() === desired)
        ?? selector.choices.find((choice) => choice.name.toLowerCase() === desired);
      if (!target) throw new Error(`ACP mode ${desired} is not advertised`);
      if (pending > 0) throw new Error("ACP mode selection is already pending");
      if (selector.current === target.id) return;
      const selected = selector;
      const started = ++revision;
      pending++;
      try {
        const result = selected.kind === "modern"
          ? await send("session/set_config_option", { configId: selected.id, value: target.id })
          : await send("session/set_mode", { modeId: target.id });
        if (started !== revision) throw new Error("Stale ACP mode acknowledgement");
        if (selected.kind === "modern") {
          const confirmed = modern(object(result)?.configOptions);
          if (!confirmed || confirmed.id !== selected.id || confirmed.current !== target.id) throw new Error("Invalid ACP mode acknowledgement");
          selector = confirmed;
        } else {
          if (!object(result)) throw new Error("Invalid ACP mode acknowledgement");
          selector = { ...selected, current: target.id };
        }
        revision++;
      } catch (error) {
        if (selector) selector = { ...selector, current: undefined };
        revision++;
        throw error;
      } finally {
        pending--;
      }
    },
  };
}

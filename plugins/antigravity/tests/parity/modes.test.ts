import { describe, expect, test } from "bun:test";
import { createModes, ModeLost } from "../../src/plugin/acp/modes.js";
import { isReadOnly } from "../../src/plugin/permission/policy.js";

const options = (currentValue: string) => [{
  id: "mode", category: "mode", type: "select", currentValue,
  options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
}];
const legacy = { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } };

describe("ACP mode selection", () => {
  test("resuming a session cannot silently drop its previously advertised selector", async () => {
    const prior = createModes(legacy);
    const resumed = createModes({}, prior.advertised);
    await expect(resumed.select("plan", async () => ({}))).rejects.toBeInstanceOf(ModeLost);
  });
  test("a scoped exception makes a blanket deny insufficient for read-only selection", () => {
    const deny = { action: "*", resource: "*", effect: "deny" } as const;
    const exception = { action: "edit", resource: "notes/*", effect: "allow" } as const;
    expect(isReadOnly([deny])).toBe(true);
    expect(isReadOnly([deny, exception])).toBe(false);
    expect(isReadOnly([exception, deny])).toBe(true);
    expect(isReadOnly([{ ...deny, action: "edit" }])).toBe(false);
  });
  test("uses the advertised modern selector and confirms the returned value", async () => {
    const calls: unknown[] = [];
    const modes = createModes({ configOptions: options("default") });
    await modes.select("plan", async (method, params) => {
      calls.push([method, params]);
      return { configOptions: options("plan") };
    });
    expect(calls).toEqual([["session/set_config_option", { configId: "mode", value: "plan" }]]);
  });

  test("legacy read-only requests plan and then returns to default", async () => {
    const calls: unknown[] = [];
    const modes = createModes(legacy);
    const send = async (method: string, params: Record<string, string>) => { calls.push([method, params]); return {}; };
    await modes.select("build", send, true);
    await modes.select("build", send);
    expect(calls).toEqual([["session/set_mode", { modeId: "plan" }], ["session/set_mode", { modeId: "default" }]]);
  });

  test("preserves old behavior when no selector was ever advertised", async () => {
    await createModes({}).select("plan", async () => { throw new Error("unexpected send"); });
  });

  test("fails closed when an advertised selector is removed", async () => {
    const modes = createModes({ configOptions: options("default") });
    modes.update({ sessionUpdate: "config_option_update", configOptions: [] });
    await expect(modes.select("plan", async () => ({}))).rejects.toBeInstanceOf(ModeLost);
  });

  test("rejects stale modern acknowledgements after a notification", async () => {
    const modes = createModes({ configOptions: options("default") });
    await expect(modes.select("plan", async () => {
      modes.update({ sessionUpdate: "config_option_update", configOptions: options("default") });
      return { configOptions: options("plan") };
    })).rejects.toThrow();
  });

  test("rejects a response that does not confirm the selected mode", async () => {
    const modes = createModes({ configOptions: options("default") });
    await expect(modes.select("plan", async () => ({ configOptions: options("default") }))).rejects.toThrow();
  });

  test("rejects stale legacy acknowledgements after a mode update", async () => {
    const modes = createModes(legacy);
    await expect(modes.select("plan", async () => {
      modes.update({ sessionUpdate: "current_mode_update", currentModeId: "default" });
      return {};
    })).rejects.toThrow();
  });

  test("does not select an unadvertised default", async () => {
    const modes = createModes({ modes: { currentModeId: "plan", availableModes: [{ id: "plan", name: "Plan" }] } });
    await expect(modes.select("build", async () => ({}))).rejects.toThrow();
  });

  for (const failure of ["stale", "invalid", "thrown"] as const) {
    test(`reconfirms the cached mode after a ${failure} switch`, async () => {
      const modes = createModes({ configOptions: options("default") });
      await expect(modes.select("plan", async () => {
        if (failure === "stale") modes.update({ sessionUpdate: "config_option_update", configOptions: options("default") });
        if (failure === "thrown") throw new Error("transport failed");
        return { configOptions: options(failure === "invalid" ? "default" : "plan") };
      })).rejects.toThrow();
      const sent: (string | undefined)[] = [];
      await modes.select("build", async (_method, params) => {
        sent.push(params.value);
        return { configOptions: options("default") };
      });
      expect(sent).toEqual(["default"]);
    });
  }

  test("does not accept the cached mode while another selection is pending", async () => {
    const modes = createModes({ configOptions: options("default") });
    let finish!: (value: unknown) => void;
    const first = modes.select("plan", () => new Promise((resolve) => { finish = resolve; }));
    const sent: (string | undefined)[] = [];
    await expect(modes.select("build", async (_method, params) => {
      sent.push(params.value);
      return { configOptions: options("default") };
    })).rejects.toThrow();
    finish({ configOptions: options("plan") });
    await first;
    expect(sent).toEqual([]);
    await modes.select("build", async (_method, params) => {
      sent.push(params.value);
      return { configOptions: options("default") };
    });
    expect(sent).toEqual(["default"]);
  });
});

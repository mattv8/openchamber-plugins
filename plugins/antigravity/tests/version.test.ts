import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_VERSION } from "../src/plugin/version.js";

test("PLUGIN_VERSION matches the package.json version", () => {
  const packageJson = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string };
  expect(PLUGIN_VERSION).toBe(packageJson.version);
});

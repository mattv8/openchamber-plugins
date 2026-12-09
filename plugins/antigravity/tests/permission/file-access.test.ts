import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { externalDirectoryRequest, resolveTarget } from "../../src/plugin/permission/file-access.js";

let root: string;
let project: string;
let outside: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "file-access-"));
  project = path.join(root, "project");
  outside = path.join(root, "outside");
  await mkdir(path.join(project, "sub"), { recursive: true });
  await mkdir(path.join(root, "outside-repo", "sub", "deeper"), { recursive: true });
  await mkdir(path.join(root, "outside-repo", ".git"));
  await mkdir(outside);
  await writeFile(path.join(outside, "info.txt"), "marker");
  await symlink(outside, path.join(project, "link-out"));
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe("file access", () => {
  test("matches the nine captured file scenarios", async () => {
    const context = { directory: project, projectDirectory: project, home: root };
    const scenarios = [
      ["../outside/info.txt", `${outside}/info.txt`, `${outside}/*`, `${outside}/*`],
      [`${outside}/info.txt`, `${outside}/info.txt`, `${outside}/*`, `${outside}/*`],
      ["../outside-repo/sub/deeper/y.txt", `${root}/outside-repo/sub/deeper/y.txt`, `${root}/outside-repo/sub/deeper/*`, `${root}/outside-repo/*`],
      ["link-out/info.txt", "link-out/info.txt", undefined, undefined],
      ["sub/b.txt", "sub/b.txt", undefined, undefined],
      ["../outside/new.txt", `${outside}/new.txt`, `${outside}/*`, `${outside}/*`],
      ["../outside/info.txt", `${outside}/info.txt`, `${outside}/*`, `${outside}/*`],
      ["../outside", outside, `${outside}/*`, `${outside}/*`],
      ["../outside", outside, `${outside}/*`, `${outside}/*`],
    ] as const;
    for (const [input, resource, external, save] of scenarios) {
      const target = await resolveTarget({ path: input }, context);
      expect(target.resource).toBe(resource);
      expect(externalDirectoryRequest([target])).toEqual(external
        ? { action: "external_directory", resources: [external], save: [save] }
        : undefined);
    }
  });

  test("uses the project root, base and home without treating a filesystem root as a project", async () => {
    const context = { directory: `${project}/sub`, projectDirectory: project, home: outside };
    expect((await resolveTarget({ path: "../x.txt" }, context)).resource).toBe("../x.txt");
    expect((await resolveTarget({ path: "x.txt", base: project }, context)).resource).toBe("../x.txt");
    expect((await resolveTarget({ path: "." }, context)).resource).toBe(".");
    expect((await resolveTarget({ path: "~" }, context)).resource).toBe(outside);
    expect((await resolveTarget({ path: "~/x" }, context)).resource).toBe(`${outside}/x`);
    expect((await resolveTarget({ path: outside }, { ...context, projectDirectory: "/" })).externalDirectory).toBeDefined();
  });

  test("uses the nearest Git or Mercurial root and preserves distinct directory resources", async () => {
    const hg = `${outside}/repo`;
    await mkdir(`${hg}/nested/deep`, { recursive: true });
    await mkdir(`${hg}/.hg`);
    await mkdir(`${hg}/nested/.git`);
    const context = { directory: project, projectDirectory: project, home: root };
    const a = await resolveTarget({ path: `${hg}/nested/deep/file` }, context);
    const b = await resolveTarget({ path: `${hg}/other` }, context);
    expect(a.externalDirectory).toEqual({ directory: `${hg}/nested/deep`, resource: `${hg}/nested/deep/*`, save: `${hg}/nested/*` });
    expect(b.externalDirectory?.save).toBe(`${hg}/*`);
    expect(externalDirectoryRequest([a, a, b])).toEqual({ action: "external_directory", resources: [`${hg}/nested/deep/*`, `${hg}/*`], save: [`${hg}/nested/*`, `${hg}/*`] });
  });

  test("distinguishes known directories from missing paths", async () => {
    const context = { directory: project, projectDirectory: project, home: root };
    expect((await resolveTarget({ path: outside }, context)).externalDirectory?.resource).toBe(`${outside}/*`);
    expect((await resolveTarget({ path: `${outside}/missing` }, context)).externalDirectory?.resource).toBe(`${outside}/*`);
    expect((await resolveTarget({ path: `${outside}/missing`, kind: "directory" }, context)).externalDirectory?.resource).toBe(`${outside}/missing/*`);
    expect((await resolveTarget({ path: outside, kind: "file" }, context)).externalDirectory?.resource).toBe(`${root}/*`);
  });

  test("accepts the real path of a project opened through a symlink", async () => {
    const alias = `${root}/alias`;
    await symlink(project, alias);
    const context = { directory: alias, projectDirectory: alias, home: root };
    const target = await resolveTarget({ path: `${project}/sub/missing/file` }, context);
    expect(target.resource).toBe("sub/missing/file");
    expect(target.externalDirectory).toBeUndefined();
  });

  test("does not canonicalize through dangling or looping symlinks", async () => {
    const alias = `${root}/alias-broken`;
    await symlink(project, alias);
    await symlink(`${outside}/missing`, `${project}/dangling`);
    await symlink("loop", `${project}/loop`);
    const context = { directory: alias, projectDirectory: alias, home: root };
    expect((await resolveTarget({ path: `${project}/dangling/file` }, context)).externalDirectory).toBeDefined();
    expect((await resolveTarget({ path: `${project}/loop/file` }, context)).externalDirectory).toBeDefined();
  });

  test("formats Windows paths and reserved local prefixes", async () => {
    const context = { directory: "C:\\project", projectDirectory: "C:\\project", home: "C:\\home", rules: path.win32 };
    expect((await resolveTarget({ path: "sub\\file" }, context)).resource).toBe("sub/file");
    expect((await resolveTarget({ path: "local:\\file" }, context)).resource).toBe("./local:/file");
    expect((await resolveTarget({ path: "local:C:\\file" }, context)).resource).toBe("./local:C:/file");
    expect((await resolveTarget({ path: "local:C:/file" }, context)).resource).toBe("./local:C:/file");
    expect((await resolveTarget({ path: "local:\\\\server\\share" }, context)).resource).toBe("./local:/server/share");
    const target = await resolveTarget({ path: "D:\\other\\file", kind: "file" }, context);
    expect(target.resource).toBe("D:/other/file");
    expect(target.externalDirectory?.resource).toBe("D:/other/*");
  });
});

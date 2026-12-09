import { access, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export interface PathContext {
  readonly directory: string;
  readonly projectDirectory: string;
  readonly home: string;
  readonly rules?: typeof import("node:path");
}

export interface ExternalDirectory {
  readonly directory: string;
  readonly resource: string;
  readonly save: string;
}

export interface Target {
  readonly absolute: string;
  readonly resource: string;
  readonly externalDirectory?: ExternalDirectory;
}

type Rules = typeof import("node:path");

function contains(parent: string, child: string, rules: Rules): boolean {
  const relative = rules.relative(parent, child);
  return relative === "" || (!rules.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${rules.sep}`));
}

function localResource(value: string, windows: boolean): string {
  const match = /^(local|wrk_[A-Za-z0-9_-]+):(.+)$/.exec(value);
  const rest = match?.[2];
  if (!rest || rest.startsWith("//")) return value;
  return rest.startsWith("/") || rest.startsWith("~") || (windows && rest.startsWith("\\")) || (windows && match?.[1] === "local" && /^[A-Za-z]:[\\/]/.test(rest)) ? `./${value}` : value;
}

function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function canonical(target: string, rules: Rules): Promise<string | undefined> {
  let current = target;
  for (;;) {
    try {
      const resolved = await realpath(current);
      return rules.resolve(resolved, rules.relative(current, target));
    } catch (error) {
      if (!missing(error)) return undefined;
      try {
        await lstat(current);
        return undefined;
      } catch (statError) {
        if (!missing(statError)) return undefined;
      }
      const parent = rules.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

async function projectRoot(directory: string, rules: Rules): Promise<string | undefined> {
  try {
    for (let current = directory;; current = rules.dirname(current)) {
      for (const marker of [".git", ".hg"]) {
        try {
          await access(rules.join(current, marker));
          return current;
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      if (rules.dirname(current) === current) return undefined;
    }
  } catch {
    return undefined;
  }
}

export async function resolveTarget(
  input: { readonly path: string; readonly base?: string; readonly kind?: "file" | "directory" },
  context: PathContext,
): Promise<Target> {
  const rules = context.rules ?? path;
  const windows = rules === path.win32;
  const format = (value: string) => windows ? value.replaceAll("\\", "/") : value;
  let written = input.path;
  if (windows) {
    written = written.replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`);
  }
  if (written === "~") written = context.home;
  else if (written.startsWith("~/") || (windows && written.startsWith("~\\"))) written = rules.join(context.home, written.slice(2));
  const absolute = rules.resolve(input.base ?? context.directory, written);
  const worktree = rules.resolve(context.projectDirectory);
  const inside = (directory: string, project: string, target: string) =>
    contains(directory, target, rules) || (project !== rules.parse(project).root && contains(project, target, rules));

  if (inside(context.directory, worktree, absolute)) {
    return { absolute, resource: format(localResource(rules.relative(context.directory, absolute) || ".", windows)) };
  }

  // Canonical comparison accepts aliases such as /var and /private/var without reversing lexical containment.
  const [realTarget, realDirectory, realProject] = await Promise.all([
    canonical(absolute, rules), canonical(context.directory, rules), canonical(worktree, rules),
  ]);
  if (realTarget && realDirectory && realProject && inside(realDirectory, realProject, realTarget)) {
    return { absolute, resource: format(localResource(rules.relative(realDirectory, realTarget) || ".", windows)) };
  }

  let kind = input.kind;
  if (!kind) {
    try {
      kind = (await stat(absolute)).isDirectory() ? "directory" : "file";
    } catch (error) {
      if (!missing(error) && !(typeof error === "object" && error !== null && "code" in error && error.code === "ELOOP")) throw error;
    }
  }
  const directory = kind === "directory" ? absolute : rules.dirname(absolute);
  const resource = format(rules.join(directory, "*"));
  const root = await projectRoot(directory, rules);
  return {
    absolute,
    resource: format(absolute),
    externalDirectory: { directory, resource, save: root ? format(rules.join(root, "*")) : resource },
  };
}

export function externalDirectoryRequest(targets: readonly Target[]): { action: "external_directory"; resources: string[]; save: string[] } | undefined {
  const external = new Map<string, ExternalDirectory>();
  for (const target of targets) {
    const item = target.externalDirectory;
    if (item && !external.has(item.resource)) external.set(item.resource, item);
  }
  if (!external.size) return undefined;
  return {
    action: "external_directory",
    resources: Array.from(external.values(), (item) => item.resource),
    save: Array.from(external.values(), (item) => item.save),
  };
}

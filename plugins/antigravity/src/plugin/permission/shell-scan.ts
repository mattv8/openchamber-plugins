// Port of OpenCode 2.4.5 `src/shell/parse.ts` (`scan`, the wrapper around the
// portable scanner in `@opencode/core/shell/scan`) without Effect. Control flow
// follows the compiled chunk `generate-z3fz6x41.js`; keep it that way so diffs
// against newer OpenCode stay easy. The parity test in
// tests/permission/shell-scan.test.ts must pass after any @opencode/core bump.
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scan as scanPosix, scanPowerShell } from "@opencode/core/shell/scan";

export interface ShellScanOptions {
  readonly home?: string | null;
  readonly path?: typeof import("node:path");
}

export type ShellScanResult =
  | {
      readonly ok: true;
      readonly commands: readonly { readonly resource: string; readonly save: string }[];
      readonly directories: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

type Rules = typeof import("node:path");

interface Part {
  readonly type: "word" | "command_parameter";
  readonly text: string;
  readonly raw: string;
  readonly unquotedTilde?: boolean;
}

interface DirectoryArgs {
  readonly directories: string[];
  readonly complete: boolean;
}

const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"]);
const POWERSHELL_LITERAL_FLAG_RE = /^-(?:lp|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|psp(?:a(?:t(?:h)?)?)?):?$/i;
const POWERSHELL_STACK_FLAG_RE = /^-(?:stack(?:name|nam|na|n)?|st):?$/i;
const TWO_WORD = new Set([
  "bazel", "brew", "bun", "cargo", "cdk", "cf", "cmake", "composer", "consul", "crictl", "deno", "docker",
  "eksctl", "firebase", "flyctl", "git", "go", "gradle", "helm", "heroku", "hugo", "ip", "kind", "kubectl",
  "kustomize", "make", "mc", "minikube", "mongosh", "mysql", "mvn", "ng", "npm", "npx", "nvm", "nx", "openssl",
  "pip", "pipenv", "pnpm", "poetry", "podman", "psql", "pulumi", "python", "pyenv", "rake", "rbenv", "redis-cli",
  "rustup", "serverless", "skaffold", "sls", "sst", "swift", "systemctl", "terraform", "tmux", "turbo", "ufw",
  "vault", "vercel", "volta", "wp", "yarn",
]);
const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"]);
const THREE_PAIR = new Set([
  "bun run", "bun x", "cargo add", "cargo run", "consul kv", "deno task", "docker builder", "docker compose",
  "docker container", "docker image", "docker network", "docker volume", "eksctl create", "git config",
  "git remote", "git stash", "ip addr", "ip link", "ip netns", "ip route", "kind create", "kubectl kustomize",
  "kubectl rollout", "mc admin", "npm exec", "npm init", "npm run", "npm view", "openssl req", "openssl x509",
  "pnpm dlx", "pnpm exec", "pnpm run", "podman container", "podman image", "pulumi stack", "terraform workspace",
  "vault auth", "vault kv", "yarn dlx", "yarn run",
]);

/** Scans `command` for `program` the way OpenCode 2.4.5's `ShellParse.scan` does. */
export function scanCommand(
  command: string,
  program: string,
  cwd: string,
  options: ShellScanOptions = {},
): ShellScanResult {
  const home = options.home === null ? undefined : (options.home ?? os.homedir());
  const rules = options.path ?? path;
  const powershell = isPowerShell(program);
  const shellName = shellBaseName(program);
  const dialect = shellName === "bash" || shellName === "zsh" ? shellName : "posix";
  const scanned = powershell ? scanPowerShell(command) : scanPosix(command, dialect);
  if (scanned.kind === "opaque") return { ok: false, reason: scanned.reason };

  const commands: { resource: string; save: string }[] = [];
  const directories: string[] = [];
  for (const item of scanned.commands) {
    if (item.declaration) continue;
    if (item.redirectPrefixEnd !== undefined) {
      const head = item.resource.slice(0, item.redirectPrefixEnd);
      const next = item.resource[item.redirectPrefixEnd];
      const separator = next === "\t" || next === "\n" ? next : " ";
      commands.push({ resource: item.resource, save: `${head}${separator}*` });
      continue;
    }
    const words = item.redirectWordCount === undefined ? item.rawWords : item.rawWords.slice(0, item.redirectWordCount);
    if (
      powershell && item.statementHead && /^foreach(?:-|$)/i.test(words[0] ?? "") && words.length > 1
      && words.slice(1).every((word) => word.startsWith("{"))
    ) continue;
    const parts: Part[] = powershell
      ? words.flatMap((raw, index) => powerShellParts(raw, item.words[index] ?? raw))
      : item.rawWords.map((raw, index) => {
        const word = item.words[index] ?? raw;
        return {
          type: "word",
          text: isStaticBashWord(raw) ? word.replaceAll("$", "\x00") : "$",
          raw,
          unquotedTilde: raw.startsWith("~"),
        };
      });
    const directoryCommand = unwrapDirectoryCommand(powershell ? words : item.rawWords, parts, powershell);
    if (directoryCommand) {
      const resolved = directoryArgs(directoryCommand, powershell, cwd, program, home, rules);
      directories.push(...resolved.directories);
      if (directoryCommand === parts && resolved.complete) continue;
    }
    const selected = prefix(words);
    const conventional = `${selected.join(" ")} *`;
    const end = item.wordEnds?.[selected.length - 1];
    const save = !powershell || end === undefined || matchWildcard(item.resource, conventional)
      ? conventional
      : powerShellSave(item.resource, item.wordEnds ?? [], end);
    commands.push({ resource: item.resource, save });
  }
  return { ok: true, commands, directories };
}

function isPowerShell(program: string): boolean {
  const name = shellBaseName(program);
  return name === "powershell" || name === "pwsh";
}

// Ports `name` from OpenCode's shell select module. The Windows branch skips
// FSUtil.windowsPath, which is not bundled; path.win32 parses the same names.
function shellBaseName(file: string): string {
  if (process.platform === "win32" || /^[A-Za-z]:[\\/]|\\|\.exe$/i.test(file)) {
    return path.win32.parse(file).name.toLowerCase();
  }
  return path.basename(file).toLowerCase();
}

function powerShellParts(raw: string, word: string): Part[] {
  const text = !raw.includes("`$") && /['"`]/.test(raw) ? word : raw.replaceAll("`$", "\x00");
  if (!/^-[A-Za-z_?][\w?-]*(?::|$)/.test(raw)) return [{ type: "word", text, raw }];
  const colon = text.indexOf(":");
  if (colon >= 0) {
    const rawColon = raw.indexOf(":");
    return colon + 1 < text.length
      ? [
        { type: "command_parameter", text: text.slice(0, colon), raw: raw.slice(0, rawColon) },
        { type: "word", text: text.slice(colon + 1), raw: rawColon >= 0 ? raw.slice(rawColon + 1) : raw },
      ]
      : [{ type: "command_parameter", text: text.slice(0, colon), raw }];
  }
  return [{ type: "command_parameter", text, raw }];
}

function powerShellSave(resource: string, wordEnds: readonly number[], end: number): string {
  if (resource[end] === "(") return `${resource.slice(0, end)}(*`;
  const boundary = wordEnds.find((value) => value >= end && (value >= resource.length || /\s/.test(resource[value] ?? "")))
    ?? end;
  const separator = /^\s+(?:`(?:\r\n|\r|\n)\s*)?/.exec(resource.slice(boundary))?.[0];
  return `${resource.slice(0, boundary)}${separator ?? " "}*`;
}

// Ports `match` from OpenCode's wildcard module, with its platform-default case folding.
export function matchWildcard(input: string, pattern: string): boolean {
  const normalized = input.replaceAll("\\", "/");
  let escaped = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`;
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "si" : "s").test(normalized);
}

function unwrapDirectoryCommand(rawWords: readonly string[], parts: Part[], powershell: boolean): Part[] | undefined {
  const head = powershell ? rawWords[0]?.toLowerCase() : rawWords[0];
  if (CWD.has(head ?? "")) return parts;
  if (powershell) return undefined;
  let index = 0;
  while (rawWords[index] === "builtin" || rawWords[index] === "command") {
    const wrapper = rawWords[index];
    index++;
    while (rawWords[index]?.startsWith("-")) {
      const flag = rawWords[index] ?? "";
      index++;
      if (flag === "--") break;
      if (wrapper === "command" && /^-[p]*[vV]/.test(flag)) return undefined;
    }
  }
  return index > 0 && CWD.has(rawWords[index] ?? "") ? parts.slice(index) : undefined;
}

function isStaticBashWord(raw: string): boolean {
  let quote: "'" | '"' | "$'" | undefined;
  let segmentStarted = false;
  let segmentLeadingDot = false;
  let segmentGlob = false;
  let hasAnsiEscape = false;
  let hasUnquotedGlob = false;
  const braces: boolean[] = [];
  const recordChar = (char: string, unquotedGlob = false): boolean => {
    if (unquotedGlob) hasUnquotedGlob = true;
    if (hasAnsiEscape && hasUnquotedGlob) return false;
    if (char === "/") {
      segmentStarted = false;
      segmentLeadingDot = false;
      segmentGlob = false;
      return true;
    }
    if (!segmentStarted) {
      segmentStarted = true;
      segmentLeadingDot = char === ".";
    }
    if (unquotedGlob) segmentGlob = true;
    return !(segmentLeadingDot && segmentGlob);
  };
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? "";
    const next = raw[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'") {
        quote = undefined;
        continue;
      }
      if (!recordChar(char)) return false;
      continue;
    }
    if (quote === "$'") {
      if (char === "\\") {
        hasAnsiEscape = true;
        if (hasUnquotedGlob) return false;
        index++;
        continue;
      }
      if (char === "'") {
        quote = undefined;
        continue;
      }
      if (!recordChar(char)) return false;
      continue;
    }
    if (quote === '"') {
      if (char === "\\" && '$`"\\\n'.includes(next)) {
        index++;
        if (next !== "\n" && !recordChar(next)) return false;
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === "`" || (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1)))) {
        return false;
      }
      if (!recordChar(char)) return false;
      continue;
    }
    if (char === "\\") {
      index++;
      if (next !== "\n" && !recordChar(next)) return false;
      continue;
    }
    if (char === "'") {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = '"';
      continue;
    }
    if (char === "$" && next === "'") {
      quote = "$'";
      index++;
      continue;
    }
    if (char === "$" && next === '"') {
      quote = '"';
      index++;
      continue;
    }
    if (
      char === "`"
      || ((char === "<" || char === ">" || char === "=") && next === "(")
      || (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1)))
    ) {
      return false;
    }
    if (char === "{") {
      braces.push(false);
      if (!recordChar(char)) return false;
      continue;
    }
    if (braces.length > 0 && (char === "," || (char === "." && next === "."))) {
      braces[braces.length - 1] = true;
    }
    if (char === "}" && braces.length > 0) {
      if (braces.pop()) return false;
      if (!recordChar(char)) return false;
      continue;
    }
    if (!recordChar(char, char === "*" || char === "?" || char === "[")) return false;
  }
  return quote === undefined;
}

function hasPowerShellDotWildcard(raw: string): boolean {
  let quote: "'" | '"' | undefined;
  let segmentStarted = false;
  let segmentLeadingDot = false;
  let segmentGlob = false;
  let hasQuoteEscape = false;
  let hasUnquotedGlob = false;
  const recordChar = (char: string, unquotedGlob = false): boolean => {
    if (unquotedGlob) hasUnquotedGlob = true;
    if (hasQuoteEscape && hasUnquotedGlob) return true;
    if (char === "/" || char === "\\") {
      segmentStarted = false;
      segmentLeadingDot = false;
      segmentGlob = false;
      return false;
    }
    if (!segmentStarted) {
      segmentStarted = true;
      segmentLeadingDot = char === ".";
    }
    if (unquotedGlob) segmentGlob = true;
    return segmentLeadingDot && segmentGlob;
  };
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? "";
    const next = raw[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'" && next === "'") {
        index++;
        if (recordChar("'")) return true;
        continue;
      }
      if (char === "'") {
        quote = undefined;
        continue;
      }
      if (recordChar(char)) return true;
      continue;
    }
    if (quote === '"') {
      if (char === "`") {
        hasQuoteEscape = true;
        if (hasUnquotedGlob) return true;
        index++;
        continue;
      }
      if (char === '"' && next === '"') {
        index++;
        if (recordChar('"')) return true;
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (recordChar(char)) return true;
      continue;
    }
    if (char === "`") {
      index++;
      if (recordChar(next)) return true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (recordChar(char, char === "*" || char === "?" || char === "[")) return true;
  }
  return false;
}

function directoryArgs(
  command: readonly Part[],
  powershell: boolean,
  cwd: string,
  shell: string,
  home: string | undefined,
  rules: Rules,
): DirectoryArgs {
  const head = command[0]?.text.toLowerCase() ?? "";
  if (head === "popd" || head === "pop-location") return { directories: [], complete: false };
  if (!powershell) {
    let endOfOptions = false;
    const operands = command.slice(1).filter((part) => {
      if (endOfOptions) return true;
      if (part.text === "--") {
        endOfOptions = true;
        return false;
      }
      if (part.text === "-") return true;
      return !part.text.startsWith("-");
    });
    if (operands.length === 0) return { directories: [], complete: false };
    const resolved = operands.map((part) =>
      part.text === "-"
        ? undefined
        : directoryArgument(part.text, false, cwd, shell, part.unquotedTilde ?? false, home, rules),
    );
    const directories = resolved.filter((item): item is string => item !== undefined);
    return { directories, complete: directories.length === operands.length };
  }

  const directories: string[] = [];
  let pathFlag = false;
  let literalFlag = false;
  let endOfParameters = false;
  let sawOperand = false;
  let complete = true;
  for (const part of command.slice(1)) {
    if (!endOfParameters && part.text === "--") {
      endOfParameters = true;
      continue;
    }
    if (pathFlag) {
      sawOperand = true;
      const value = !literalFlag && (hasPowerShellDotWildcard(part.raw) || part.text === "-" || part.text === "+")
        ? undefined
        : directoryArgument(part.text, true, cwd, shell, false, home, rules);
      if (value) directories.push(value);
      if (!value) complete = false;
      pathFlag = false;
      literalFlag = false;
      continue;
    }
    if (!endOfParameters && part.type === "command_parameter") {
      if (POWERSHELL_STACK_FLAG_RE.test(part.text)) {
        complete = false;
        return { directories, complete };
      }
      literalFlag = POWERSHELL_LITERAL_FLAG_RE.test(part.text);
      pathFlag = literalFlag || /^-p(?:ath|at|a)?:?$/i.test(part.text);
      continue;
    }
    sawOperand = true;
    const value = hasPowerShellDotWildcard(part.raw) || (!endOfParameters && (part.raw === "-" || part.raw === "+"))
      ? undefined
      : directoryArgument(part.text, true, cwd, shell, false, home, rules);
    if (value) directories.push(value);
    if (!value) complete = false;
  }
  return { directories, complete: sawOperand && complete };
}

function directoryArgument(
  value: string,
  powershell: boolean,
  cwd: string,
  shell: string,
  unquotedTilde: boolean,
  home: string | undefined,
  rules: Rules,
): string | undefined {
  if (!powershell) return expandKnownDirectory(value, false, cwd, unquotedTilde, home, rules);
  const quote = value[0];
  const text = (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value;
  if (home === undefined) {
    return expandKnownDirectory(
      text.replace(/\$(?:\{PWD\}|PWD(?=$|[\\/]))/gi, () => cwd),
      true,
      cwd,
      false,
      home,
      rules,
    );
  }
  const expanded = text
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => environment(key) ?? "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => environment(key) ?? "")
    .replace(/\$(?:\{(HOME|PWD|PSHOME)\}|(HOME|PWD|PSHOME)(?=$|[\\/]))/gi, (_, braced: string | undefined, bare: string | undefined) => {
      const key = (braced ?? bare ?? "").toUpperCase();
      if (key === "HOME") return home;
      if (key === "PWD") return cwd;
      return rules.dirname(shell);
    });
  return expandKnownDirectory(expanded, true, cwd, false, home, rules);
}

function expandKnownDirectory(
  value: string,
  powershell: boolean,
  cwd: string,
  unquotedTilde: boolean,
  home: string | undefined,
  rules: Rules,
): string | undefined {
  if (value.includes("$") || value.includes("`") || (powershell && value.startsWith("("))) return undefined;
  const resolved = value.replaceAll("\x00", "$");
  const windows = rules === path.win32;
  if (resolved.startsWith("~")) {
    if (home === undefined) return unquotedTilde || powershell ? resolved : `./${resolved}`;
    if (resolved === "~") return home;
    if (resolved.startsWith("~/") || (windows && resolved.startsWith("~\\"))) return rules.join(home, resolved.slice(2));
  }
  if (unquotedTilde && !windows) {
    if (resolved === "~+") return cwd;
    if (resolved.startsWith("~+/")) return rules.join(cwd, resolved.slice(3));
    if (/^~(?:[-+](?:\d+)?|\d+)(?=$|\/)/.test(resolved)) return undefined;
    const userMatch = /^~([A-Za-z_][A-Za-z0-9._-]*)(?=$|\/)/.exec(resolved);
    if (userMatch) {
      const user = userMatch[1] ?? "";
      const userHome = resolveUserHome(user);
      if (!userHome) return undefined;
      return rules.join(userHome, resolved.slice(user.length + 1));
    }
  }
  return resolved;
}

let cachedPasswdHomes: Map<string, string> | undefined;

function passwdHomes(): Map<string, string> {
  if (cachedPasswdHomes) return cachedPasswdHomes;
  let content = "";
  try {
    content = readFileSync("/etc/passwd", "utf8");
  } catch {
    content = "";
  }
  const entries = content.split("\n").flatMap((line): [string, string][] => {
    if (!line || line.startsWith("#")) return [];
    const fields = line.split(":");
    const name = fields[0];
    const home = fields[5];
    return name && home ? [[name, home]] : [];
  });
  cachedPasswdHomes = new Map(entries);
  return cachedPasswdHomes;
}

function resolveUserHome(user: string): string | undefined {
  let current: { username: string; homedir: string } | undefined;
  try {
    current = os.userInfo();
  } catch {
    current = undefined;
  }
  if (current && current.username === user && current.homedir) return current.homedir;
  const fromPasswd = passwdHomes().get(user);
  if (fromPasswd) return fromPasswd;
  if (process.platform === "darwin") {
    const candidate = path.join("/Users", user);
    if (isDirectory(candidate)) return candidate;
  }
  return undefined;
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function environment(key: string): string | undefined {
  if (process.platform !== "win32") return process.env[key];
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase());
  return name ? process.env[name] : undefined;
}

function prefix(tokens: readonly string[]): readonly string[] {
  const head = tokens[0] ?? "";
  if (tokens.length > 1 && THREE_PAIR.has(`${head} ${tokens[1]}`)) return tokens.slice(0, 3);
  if (THREE_WORD.has(head)) return tokens.slice(0, 3);
  return TWO_WORD.has(head) ? tokens.slice(0, 2) : tokens.slice(0, 1);
}

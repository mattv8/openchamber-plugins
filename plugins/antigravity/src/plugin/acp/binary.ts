import { posix, win32 } from "node:path";

export interface BinaryOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  readonly homedir: string;
  readonly isFile: (path: string) => boolean;
}

export function isExecutablePathAbsolute(value: string, platform: string): boolean {
  if (platform !== "win32") return posix.isAbsolute(value);
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+(?:[\\/]|$)/.test(value);
}

export function resolveBinary(options: BinaryOptions): string | undefined {
  const { env, platform, homedir, isFile } = options;
  const path = platform === "win32" ? win32 : posix;
  const executable = platform === "win32" ? "agy.exe" : "agy";
  const override = env.OPENCODE_ANTIGRAVITY_PATH;
  if (override) return isExecutablePathAbsolute(override, platform) && isFile(override) ? override : undefined;
  const pathValue = platform === "win32"
    ? Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1]
    : env.PATH;
  const candidates = [
    ...(pathValue ?? "").split(platform === "win32" ? ";" : ":").filter((directory) => isExecutablePathAbsolute(directory, platform)).map((directory) => path.join(directory, executable)),
    ...(isExecutablePathAbsolute(homedir, platform) ? [path.join(homedir, ".local", "bin", "agy")] : []),
    ...(platform === "win32" ? [] : ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
  ];
  return candidates.find(isFile);
}

import { describe, expect, test } from "bun:test";
import path from "node:path";
import { scanCommand, type ShellScanOptions, type ShellScanResult } from "../../src/plugin/permission/shell-scan.js";

// The real OpenCode 2.4.5 wrapper, loaded from the installed core so the test compares against it.
const coreDir = path.dirname(Bun.resolveSync("@opencode/core/package.json", import.meta.dir));
const { Effect } = await import(Bun.resolveSync("effect", coreDir));
const { scan: scanWithOpenCode } = await import("@opencode/core/shell/parse");

const CWD = "/work/project";
const HOME = "/home/tester";

const POSIX_PROGRAMS = ["/bin/bash", "/bin/zsh", "/bin/sh"];
const POWERSHELL_PROGRAMS = ["pwsh", "powershell.exe", "/opt/microsoft/powershell/7/pwsh"];

const POSIX_COMMANDS = [
  "ls",
  "ls -la src",
  "echo hello world",
  "ls ../outside",
  "cat /etc/hosts",
  "cat ~/notes.txt",
  "echo a && echo b",
  "echo a || echo b",
  "echo a; echo b",
  "echo a | grep a",
  "echo a\necho b",
  "echo a |& cat",
  "echo a && echo b; echo c || echo d",
  "cd ../outside && ls",
  "cd ../outside; ls",
  "cd outside",
  "cd /tmp",
  "cd ~",
  "cd ~/projects",
  "cd ~user",
  "cd ~+/sub",
  "cd -",
  "cd -- -weird",
  "cd",
  'cd "../my dir"',
  "cd '../my dir'",
  'cd "$HOME"',
  "cd $HOME",
  "cd ${HOME}",
  "cd $(pwd)",
  "cd `pwd`",
  "chdir ../outside",
  "pushd ../outside",
  "popd",
  "builtin cd ../outside && ls",
  "command cd ../outside",
  "command -v cd",
  "command -p cd ../outside",
  "builtin -- cd ../outside",
  "echo 'single quoted'",
  'echo "double $x"',
  `echo "it's"`,
  "echo it\\'s",
  "echo $'tab\\there'",
  "echo \\$HOME",
  "echo $VAR",
  "echo ${VAR}",
  "echo $(date)",
  "echo `date`",
  "echo ${VAR:-default}",
  "ls > out.txt",
  "ls >> out.txt",
  "ls 2>&1",
  "cat < input.txt",
  "ls &> all.txt",
  "ls > ../outside/out.txt",
  "cat <<EOF\nhello\nEOF",
  "cat <<'EOF'\n$HOME\nEOF",
  "ls *.txt",
  "ls src/**/*.ts",
  "rm -rf ./build",
  "export X=1",
  "declare -x Y=2",
  "local z=3",
  "readonly W=4",
  "FOO=1 make build",
  "FOO=1 BAR=2 node app.js",
  "(cd ../outside && ls)",
  "{ echo a; echo b; }",
  "f() { echo hi; }; f",
  "if true; then echo y; fi",
  "for f in a b; do echo $f; done",
  "while false; do echo x; done",
  "case $x in a) echo a;; esac",
  "git status",
  "git status --short",
  "git -C ../outside status",
  "npm run build",
  "npm install",
  "docker compose up -d",
  "docker ps",
  "gh pr view 1",
  "aws s3 ls",
  "bun x tsc --noEmit",
  "bun run check",
  "kubectl get pods",
  'eval "ls ../outside"',
  "source ./env.sh",
  "exec ls",
  "time ls",
  "! ls",
  "echo '",
  'echo "unterminated',
  "echo a \\",
  "echo $(",
  "ls `",
  "cat <<EOF\nno end",
  "echo ${",
  "",
  "   ",
  "true # comment",
  "echo a &",
  "echo a & echo b",
];

const POWERSHELL_COMMANDS = [
  "Set-Location ../outside",
  "Set-Location -LiteralPath '../outside'",
  "Set-Location -LiteralPath:../outside",
  "Set-Location -PSPath ../outside",
  "cd ../outside",
  "cd ~",
  "cd $HOME",
  "cd $env:USERPROFILE",
  "cd ${env:HOME}",
  "cd $PWD\\sub",
  "cd ..\\outside",
  "cd C:\\Users\\x",
  "cd 'a b'",
  'cd "a b"',
  "cd `$x",
  "cd *",
  "cd -",
  "cd -Path ../outside",
  "cd -- ../outside",
  "cd -StackName x",
  "pushd ../outside",
  "popd",
  "chdir ../outside",
  "Push-Location -LiteralPath ../outside",
  "foreach ($f in $x) { echo $f }",
  "foreach { $_ }",
  "foreach-object { $_ }",
  "Get-ChildItem -Path:.\\src",
  "Get-ChildItem -Filter:*.ts",
  "Get-Content -Path ../outside/info.txt",
  "Get-ChildItem -LiteralPath 'x'",
  "git status",
  "npm run build",
  "echo hi | Select-String hi",
  "Write-Output 'a'; Write-Output 'b'",
  'Write-Output "$env:USERNAME"',
  "& 'C:\\Program Files\\tool.exe' --flag",
  "Remove-Item -Recurse ./build",
  "$x = 1",
  "if ($x) { echo y }",
  "function f { echo hi }; f",
  "echo a && echo b",
  "echo a || echo b",
  "echo a -- b",
  "echo --%",
  "echo a > out.txt",
  "echo a 2>&1",
  "Get-Item ../outside/info.txt | Out-Null",
  "cd ../outside; ls",
  "cd '",
  'echo "unterminated',
  "bun x tsc",
  "docker compose up",
  "aws s3 ls",
  "gh pr view 1",
];

const SIMPLE_OPTIONS: ShellScanOptions[] = [{ home: HOME }, { home: null }];

const corpus: { program: string; command: string; options: ShellScanOptions }[] = [
  ...POSIX_PROGRAMS.flatMap((program) =>
    POSIX_COMMANDS.flatMap((command) => SIMPLE_OPTIONS.map((options) => ({ program, command, options }))),
  ),
  ...POWERSHELL_PROGRAMS.flatMap((program) =>
    POWERSHELL_COMMANDS.flatMap((command) => [
      ...SIMPLE_OPTIONS,
      { home: "C:\\Users\\tester", path: path.win32 },
    ].map((options) => ({ program, command, options }))),
  ),
];

type WrapperResult = ShellScanResult & { readonly tag?: string };

// Runs the real wrapper and normalizes its Effect result into the port's union.
async function runWrapper(command: string, program: string, options: ShellScanOptions): Promise<WrapperResult> {
  const result = await Effect.runPromise(Effect.result(scanWithOpenCode(command, program, CWD, options)));
  if (result._tag === "Success") {
    const value = result.success;
    return { ok: true, commands: value.commands, directories: value.directories };
  }
  return { ok: false, reason: result.failure.reason, tag: result.failure._tag };
}

function asPortResult(result: WrapperResult): ShellScanResult {
  return result.ok ? { ok: true, commands: result.commands, directories: result.directories } : { ok: false, reason: result.reason };
}

describe("shell scan parity with OpenCode 2.4.5 ShellParse.scan", () => {
  test(`corpus has at least 80 entries (${corpus.length})`, () => {
    expect(corpus.length).toBeGreaterThanOrEqual(80);
  });

  for (const { program, command, options } of corpus) {
    const label = `${program} ${JSON.stringify(command)} home=${options.home === null ? "none" : options.home} rules=${options.path ? "win32" : "default"}`;
    test(label, async () => {
      const expected = await runWrapper(command, program, options);
      expect(scanCommand(command, program, CWD, options)).toEqual(asPortResult(expected));
    });
  }

  test("opaque results carry the same reason and the OpenCode error tag", async () => {
    const reasons = ["echo '", 'echo "unterminated'];
    for (const command of reasons) {
      const expected = await runWrapper(command, "/bin/bash", { home: HOME });
      expect(expected).toEqual({ ok: false, reason: "unterminated-quote", tag: "ShellParse.OpaqueError" });
      expect(scanCommand(command, "/bin/bash", CWD, { home: HOME })).toEqual({ ok: false, reason: "unterminated-quote" });
    }
  });

  test("cd-like targets resolve against the working directory and home", () => {
    expect(scanCommand("cd ../outside && ls", "/bin/bash", CWD, { home: HOME })).toEqual({
      ok: true,
      commands: [{ resource: "ls", save: "ls *" }],
      directories: ["../outside"],
    });
    expect(scanCommand("cd ~/projects", "/bin/bash", CWD, { home: HOME })).toEqual({
      ok: true,
      commands: [],
      directories: [`${HOME}/projects`],
    });
  });
});

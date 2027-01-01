import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type BashOperations } from "@earendil-works/pi-coding-agent";

// Never look up the runner or taskkill in an untrusted project's working directory.
export const directory = fileURLToPath(new URL(".", import.meta.url));
const bundled = join(directory, "native", "fastsh.exe");
const appData = process.env.LOCALAPPDATA;
export const runner = [
  bundled,
  join(getAgentDir(), "bin", "fastsh.exe"),
  ...(appData && isAbsolute(appData) ? [join(appData, "fastsh", "fastsh.exe")] : []),
].find(path => isAbsolute(path) && existsSync(path)) ?? bundled;

export function environment(env = process.env) {
  return { ...env };
}

export function stopTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  const result = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
    windowsHide: true, stdio: "ignore", timeout: 3000,
  });
  if (result.status !== 0) child.kill();
}

export type Options = Parameters<BashOperations["exec"]>[2] & {
  onStderr?: (data: Buffer) => void;
};
export type Request = { preview_bytes?: number } & (
  { cmd: string } | { cmds: string[]; max_concurrency?: number; timeout_ms?: number }
);
export type Reply = { exitCode: number | null; previews?: (string | null)[] };

export async function runCli(request: Request, cwd: string, options: Options) {
  const { signal, onData, timeout } = options;
  const args = "cmd" in request ? ["run", "--quiet", "--no-stdin", "--", request.cmd] : ["batch", "--stdin", "--json"];
  let input: string | undefined;
  if ("cmds" in request) {
    if (request.max_concurrency) args.push("--max-concurrency", String(request.max_concurrency));
    if (request.timeout_ms) args.push("--timeout-ms", String(request.timeout_ms));
    input = JSON.stringify(request.cmds);
  }
  const child = spawn(runner, args, { cwd, env: environment(options.env), windowsHide: true });
  let failure: Error | undefined;
  function stop(error: Error) {
    if (failure) return;
    failure = error;
    stopTree(child);
  }
  const abort = () => stop(new Error("aborted"));
  const timer = timeout ? setTimeout(() => stop(new Error(`timeout:${timeout}`)), timeout * 1000) : undefined;
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<{ exitCode: number | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => failure ? reject(failure) : resolve({ exitCode: code }));
      child.stdin.on("error", stop);
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("error", stop);
        stream.on("data", (data: Buffer) => {
          if (failure) return;
          const receive = stream === child.stderr ? options.onStderr ?? onData : onData;
          try { receive(data); } catch (e) { stop(e as Error); }
        });
      }
      child.stdin.end(input);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

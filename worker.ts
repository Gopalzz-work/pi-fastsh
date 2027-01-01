import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { directory, environment, runCli, runner, type Options, type Reply, type Request } from "./process.ts";

const binary = join(directory, "native", "fastsh-worker-v2.exe");
const launcher = join(directory, "session-job.exe");
const maxWorkers = 3;
const idleMs = 120_000;

// Each worker has a single outstanding request. Its Windows job contains both
// the native runner and its descendants, so cancellation cannot hit another call.
class Worker {
  private child: ChildProcessWithoutNullStreams;
  private idle?: NodeJS.Timeout;
  private receive?: (chunk: Buffer) => void;
  private reject?: (err: Error) => void;
  private diagnostic = "";
  private stopped = false;

  constructor(readonly cwd: string, readonly env: NodeJS.ProcessEnv, private remove: (w: Worker) => void) {
    this.child = spawn(launcher, [String(process.pid), binary], { cwd, env, windowsHide: true });
    const fail = (err: Error) => this.stop(err);
    this.child.on("error", fail);
    this.child.stdin.on("error", fail);
    this.child.stdout.on("error", fail);
    this.child.stderr.on("error", fail);
    this.child.stderr.on("data", data => { this.diagnostic = (this.diagnostic + data).slice(-2048); });
    this.child.once("close", code => this.stop(new Error(`Fastsh worker exited (${code}): ${this.diagnostic}`)));
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        if (!this.receive) throw new Error("Unexpected Fastsh worker output");
        this.receive(chunk);
      } catch (err) { this.stop(err as Error); }
    });
  }

  get available() { return !this.stopped && !this.receive; }

  // Idle workers must not keep a print-mode or SDK host alive.
  private referenced(active: boolean) {
    const method = active ? "ref" : "unref";
    this.child[method]();
    for (const pipe of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      const handle = pipe as { ref?: () => void; unref?: () => void };
      handle[method]?.();
    }
  }

  stop(err = new Error("Fastsh worker stopped")) {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.idle);
    this.remove(this);
    this.child.kill();
    this.reject?.(err);
  }

  async execute(request: Request, { signal, timeout, onData, onStderr = onData }: Options) {
    clearTimeout(this.idle);
    this.referenced(true);
    const abort = () => this.stop(new Error("aborted"));
    const timer = timeout ? setTimeout(() => this.stop(new Error(`timeout:${timeout}`)), timeout * 1000) : undefined;
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<Reply>((resolve, reject) => {
        this.reject = reject;
        // FSW2: exit code and three lengths (little endian). Raw streams first,
        // then optional JSON previews, never mixed into programmatic output.
        const header = Buffer.alloc(20);
        const previews: Buffer[] = [];
        let filled = 0, stdout = 0, stderr = 0, remaining = 0;
        this.receive = chunk => {
          if (filled < header.length) {
            const count = chunk.copy(header, filled);
            filled += count;
            if (filled < header.length) return;
            if (header.toString("ascii", 0, 4) !== "FSW2") throw new Error("Invalid Fastsh worker frame");
            stdout = header.readUInt32LE(8);
            stderr = header.readUInt32LE(12);
            remaining = header.readUInt32LE(16);
            chunk = chunk.subarray(count);
          }
          if (chunk.length > stdout + stderr + remaining) throw new Error("Excess Fastsh worker data");
          const n = Math.min(stdout, chunk.length);
          const m = Math.min(stderr, chunk.length - n);
          if (n) onData(chunk.subarray(0, n));
          if (m) onStderr(chunk.subarray(n, n + m));
          if (chunk.length > n + m) previews.push(chunk.subarray(n + m));
          stdout -= n;
          stderr -= m;
          remaining -= chunk.length - n - m;
          if (!stdout && !stderr && !remaining) resolve({
            exitCode: header.readInt32LE(4),
            previews: previews.length ? JSON.parse(Buffer.concat(previews).toString("utf8")) : undefined,
          });
        };
        this.child.stdin.write(JSON.stringify(request) + "\n");
      });
    } catch (error) {
      // Never replay a failed request: it may already have modified files.
      this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.receive = this.reject = undefined;
      if (!this.stopped) {
        this.idle = setTimeout(() => this.stop(), idleMs).unref();
        this.referenced(false);
      }
    }
  }
}

export function createRunner() {
  const pool = new Set<Worker>();
  function run(request: Request, cwd: string, options: Options): Promise<Reply> {
    const { signal, timeout } = options;
    if (signal?.aborted) throw new Error("aborted");
    if (timeout !== undefined && !(timeout > 0 && timeout * 1000 <= 2147483647)) {
      throw new Error("Invalid timeout in seconds");
    }
    const env: NodeJS.ProcessEnv = environment(options.env);
    if (env.PI_FASTSH_WORKER === "0") return runCli(request, cwd, options);
    const idle = [...pool].filter(w => w.available);
    const match = idle.find(w => w.cwd === cwd && isDeepStrictEqual(w.env, env));
    if (match) return match.execute(request, options);
    // A different environment (including PI_*, PATH or FASTSH_ROOT) must never
    // inherit stale values. Never serialize parallel calls behind a long job.
    if (pool.size >= maxWorkers && !idle.length) return runCli(request, cwd, options);
    const workerFile = statSync(binary, { throwIfNoEntry: false });
    if (!workerFile || workerFile.mtimeMs < statSync(runner).mtimeMs || !statSync(launcher, { throwIfNoEntry: false })) {
      return runCli(request, cwd, options);
    }
    if (pool.size >= maxWorkers) idle[0].stop();
    const worker = new Worker(cwd, env, w => pool.delete(w));
    pool.add(worker);
    return worker.execute(request, options);
  }
  const operations: BashOperations = { exec: (cmd, cwd, options) => run({ cmd }, cwd, options) };
  return { run, operations, close() { for (const worker of pool) worker.stop(); } };
}

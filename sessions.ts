import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { getShellConfig, SHELL_COMMAND_ENV_VAR, truncateTail, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { directory, environment } from "./process.ts";
import { TerminalScreen } from "./terminal.ts";

const pipeLauncher = join(directory, "session-job.exe");
const ptyLauncher = join(directory, "session-pty.exe");

// fastsh run buffers until exit. Persistent jobs use Pi's configured Bash.
function launch(cwd: string, request: SessionRequest, pi: ExtensionAPI) {
  const { command, pty, cols = 120, rows = 40 } = request;
  const { shellPath, shellCommandPrefix } = pi.getSettings();
  const config = getShellConfig(shellPath);
  if (!isAbsolute(config.shell) || config.commandTransport === "stdin") {
    throw new Error("Live sessions require an absolute path to Bash (e.g. Git Bash)");
  }
  const env: NodeJS.ProcessEnv = environment();
  if (pty) {
    env.TERM = "xterm-256color";
    env.HISTFILE = "/dev/null";
    env.PS1 = "pi$ ";
  }
  const args = command ? [...config.args] : ["--noprofile", "--norc", pty ? "-i" : "-s"];
  if (command) {
    const script = shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command;
    if (config.commandTransport === "env") env[SHELL_COMMAND_ENV_VAR] = script;
    else args.push(script);
  }
  const launcher = pty ? ptyLauncher : pipeLauncher;
  const dimensions = pty ? [String(cols), String(rows)] : [];
  const child = spawn(launcher, [String(process.pid), ...dimensions, config.shell, ...args], { cwd, env, windowsHide: true });
  return { child, cols, rows, prefix: command ? undefined : shellCommandPrefix };
}

function start(cwd: string, request: SessionRequest, pi: ExtensionAPI) {
  const { child, cols, rows, prefix } = launch(cwd, request, pi);
  const id = randomUUID();
  let output = "", truncated = false, closed = false, busy = false;
  let wake: (() => void) | undefined;
  let inputError: Error | undefined;
  function append(data: string) {
    output += data;
    if (output.length > 256 * 1024) {
      output = output.slice(-256 * 1024);
      truncated = true;
    }
    wake?.();
  }
  let dirty = false;
  const screen = request.pty ? new TerminalScreen(child, cols, rows, () => {
    dirty = true;
    wake?.();
  }) : undefined;
  for (const stream of [child.stdout, child.stderr]) {
    if (!screen) stream.setEncoding("utf8").on("data", append);
    stream.on("error", e => append(`\n${e.message}\n`));
  }
  child.stdin.on("error", err => { inputError = err; wake?.(); });
  child.on("error", err => append(`\n${err.message}\n`));
  function finish() { closed = true; wake?.(); }
  child.once("close", () => screen ? screen.finish(finish) : finish());
  function status() {
    return { id, state: closed ? "exited" : "running", exit_code: child.exitCode,
      pty: !!screen, ...screen?.status() };
  }
  function kill() {
    if (!closed && child.exitCode === null) child.kill();
  }
  function write(input: string | undefined, eof: boolean, keys: string[] = []) {
    if (input === undefined && !eof && !keys.length) throw new Error("write requires input, keys or eof");
    if (inputError) throw inputError;
    if (closed || !child.stdin.writable) throw new Error("Session stdin is closed");
    if (child.stdin.writableLength > 1024 * 1024) throw new Error("Session stdin is backed up; wait before writing");
    if (screen) {
      if (eof) throw new Error("For a PTY send Ctrl+D, exit, or kill instead of closing stdin");
      screen.write(input ?? "", keys);
    } else {
      if (keys.length) throw new Error("keys requires pty: true at start");
      if (input !== undefined) child.stdin.write(input);
      if (eof) child.stdin.end();
    }
  }
  async function prepare(args: SessionRequest) {
    if (args.action === "start") {
      if (screen) await screen.ready;
      if (prefix) write(prefix + "\n", false);
    }
    if (args.action === "snapshot" && !screen) throw new Error("snapshot requires a PTY session");
    if (args.action === "resize") {
      if (!screen || !args.cols || !args.rows) throw new Error("resize requires a PTY, cols and rows");
      await screen.resize(args.cols, args.rows);
    }
  }

  function wait(args: SessionRequest, previous: string | undefined, signal?: AbortSignal) {
    const target = args.action === "kill" ? "@exit" : args.wait_for;
    const ms = args.wait_ms ?? defaultWait(args);
    // A previous prompt is often still visible above the command just sent.
    // Do not let an unchanged match satisfy a new write.
    let oldMatch = previous && target ? previous.lastIndexOf(target) : -1;
    const ready = () => {
      if (closed || signal?.aborted || (args.action === "write" && inputError)) return true;
      if (target === "@exit" || (screen && !dirty && args.action !== "snapshot")) return false;
      const text = screen?.snapshot() ?? output;
      if (!target) return text.length > 0;
      const pos = text.lastIndexOf(target);
      if (pos === -1) oldMatch = -1;
      return pos >= 0 && pos !== oldMatch;
    };
    if (!ms || ready()) return false;
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => finishWait(true), ms);
      const abort = () => finishWait(false);
      function finishWait(timedOut: boolean) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        wake = undefined;
        resolve(timedOut);
      }
      wake = () => { if (ready()) finishWait(false); };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async function interact(args: SessionRequest, signal?: AbortSignal) {
    if (busy) throw new Error(`Session ${id} already has a pending read/write`);
    busy = true;
    try {
      signal?.throwIfAborted();
      await prepare(args);
      signal?.throwIfAborted();
      let previous: string | undefined;
      if (args.action === "write") {
        previous = screen?.snapshot();
        write(args.input, !!args.eof, args.keys);
        dirty = false;
      }
      const timedOut = await wait(args, previous, signal);
      signal?.throwIfAborted();
      if (args.action === "write" && inputError) throw inputError;
      const tail = truncateTail(screen?.snapshot() ?? output);
      if (args.action !== "snapshot") dirty = false;
      const result = { ...status(), output: tail.content, truncated: truncated || tail.truncated, timed_out: timedOut };
      output = "";
      truncated = false;
      return result;
    } finally {
      busy = false;
    }
  }
  return { id, status, kill, interact, get closed() { return closed; }, get busy() { return busy; } };
}

type SessionRequest = {
  action: string; command?: string; input?: string; eof?: boolean; wait_ms?: number; wait_for?: string;
  pty?: boolean; cols?: number; rows?: number; keys?: string[];
};
function defaultWait(args: SessionRequest) {
  if (args.action === "kill" || args.wait_for) return 10000;
  if (args.action === "snapshot" || args.action === "resize") return 0;
  if (args.action === "start" && args.pty) return 750;
  if (args.action === "start" && !args.command) return 0;
  return 100;
}

const summary = {
  id: Type.String(), state: Type.String(), exit_code: Type.Union([Type.Integer(), Type.Null()]),
  pty: Type.Boolean(), cols: Type.Optional(Type.Integer()), rows: Type.Optional(Type.Integer()),
  cursor: Type.Optional(Type.Object({ x: Type.Integer(), y: Type.Integer() })),
};
export function registerSessions(pi: ExtensionAPI) {
  if (!existsSync(pipeLauncher) || !existsSync(ptyLauncher)) return false;
  const jobs = new Map<string, ReturnType<typeof start>>();
  pi.on("session_shutdown", () => {
    for (const job of jobs.values()) job.kill();
    jobs.clear();
  });
  pi.registerTool({
    name: "bash_session", label: "Bash session",
    promptSnippet: "Start and interact with persistent Bash processes and servers",
    description: "Persistent Bash sessions until Pi reload or shutdown. Start without command for a reusable shell. Pipes (default) consume pending output. Set pty:true for interactive Windows ConPTY: output is the visible terminal screen, snapshot reads it immediately, resize takes cols and rows. Kill stops the process tree.",
    parameters: Type.Object({
      action: Type.String({ enum: ["start", "read", "write", "list", "kill", "resize", "snapshot"] }),
      pty: Type.Optional(Type.Boolean({ description: "Start with native ConPTY instead of pipes" })),
      cols: Type.Optional(Type.Integer({ minimum: 10, maximum: 300, description: "Terminal width, default 120" })),
      rows: Type.Optional(Type.Integer({ minimum: 2, maximum: 120, description: "Terminal height, default 40" })),
      keys: Type.Optional(Type.Array(Type.String({ maxLength: 16 }), { minItems: 1, maxItems: 128,
        description: "PTY write: keys after input, e.g. Enter, Tab, Escape, Up, Down, Left, Right, Ctrl+C, F1" })),
      command: Type.Optional(Type.String({ minLength: 1, description: "Command for start; defaults to a Bash shell" })),
      id: Type.Optional(Type.String({ description: "Session ID except for start and list" })),
      input: Type.Optional(Type.String({ maxLength: 262144, description: "Text to write; newlines send Enter in PTY mode" })),
      eof: Type.Optional(Type.Boolean({ description: "Pipes only: close stdin after write" })),
      wait_for: Type.Optional(Type.String({ minLength: 1, description: "Literal substring or @exit; defaults to any output" })),
      wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 170000, description: "Wait budget (default 10000 with wait_for); 0 polls" })),
    }),
    outputSchema: Type.Union([
      Type.Object({ sessions: Type.Array(Type.Object(summary)) }),
      Type.Object({ ...summary, output: Type.String(), truncated: Type.Boolean(), timed_out: Type.Boolean() }),
    ]),
    async execute(_call, args, signal, _update, ctx) {
      const { action, id } = args;
      signal?.throwIfAborted();
      if (action === "list") {
        const data = { sessions: Array.from(jobs.values(), j => j.status()) };
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, details: undefined };
      }
      let job = id ? jobs.get(id) : undefined;
      if (action === "start") {
        if (jobs.size >= 16) {
          const old = Array.from(jobs.values()).find(j => j.closed);
          if (!old) throw new Error("16 sessions running; kill one first");
          jobs.delete(old.id);
        }
        job = start(ctx.cwd, args, pi);
        jobs.set(job.id, job);
      }
      if (!job) throw new Error("Missing or unknown session id; use action=list");
      if (action === "kill") {
        job.kill();
        if (job.busy) {
          const data = { ...job.status(), output: "", truncated: false, timed_out: false };
          return { content: [{ type: "text", text: "Stop requested; pending call will receive final output" }], structuredContent: data, details: undefined };
        }
      }
      try {
        const data = await job.interact(args, signal);
        const { output, ...info } = data;
        return { content: [{ type: "text", text: `${JSON.stringify(info)}\n${output}` }], structuredContent: data, details: undefined };
      } catch (e) {
        if (action === "start") { job.kill(); jobs.delete(job.id); }
        throw e;
      }
    },
  });
  return true;
}

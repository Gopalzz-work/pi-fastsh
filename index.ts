import { existsSync } from "node:fs";
import { createBashToolDefinition, createLocalBashOperations, truncateHead, type BashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { runner } from "./process.ts";
import { createRunner } from "./worker.ts";
import { registerSessions } from "./sessions.ts";

const raw = Type.Optional(Type.Boolean({ description: "Skip Fastsh output previews; Pi's normal output limits still apply." }));

// Fastsh closes the Windows job (including the browser daemon) after each
// executable. Route direct browser calls through Pi's normal Bash instead.
function useBrowserShell(command: string) {
  return !process.env.FASTSH_ROOT && /^\s*agent-browser(?:\s|$)/i.test(command);
}

function previewBytes(call: string, skip?: boolean) {
  // Pi 1.12 assigns nested tool calls (including codemode) <parent id>/<n>.
  if (skip || /\/\d+$/.test(call) || process.env.PI_FASTSH_COMPACT === "0") return undefined;
  const bytes = Number(process.env.PI_FASTSH_PREVIEW_BYTES);
  return Number.isInteger(bytes) && bytes >= 2048 && bytes <= 32768 ? bytes : 16384;
}

const batchOutput = Type.Object({
  elapsed_ms: Type.Number(),
  jobs: Type.Array(Type.Object({
    cmd: Type.String(), exit_code: Type.Integer(), elapsed_ms: Type.Number(),
    stdout: Type.String(), stderr: Type.String(), timed_out: Type.Boolean(),
  })),
});

function batchText(result: Static<typeof batchOutput>, previews?: (string | null)[]) {
  const report = result.jobs.map((j, i) =>
    `[${i + 1}] ${j.cmd} (${j.timed_out ? "timeout" : `exit ${j.exit_code}`})\n${previews?.[i] ?? (j.stdout + j.stderr)}`
  ).join("\n");
  const head = truncateHead(report);
  if (!head.truncated) return head.content;
  // An early, unfiltered job can push a later preview's recovery path past Pi's limit.
  const links = previews?.flatMap((text, i) => {
    const footer = text?.split("\n").at(-1);
    return footer?.startsWith("[Fastsh preview. Full output: ") && !head.content.includes(footer)
      ? [`[${i + 1}] ${footer}`] : [];
  }) ?? [];
  return [head.content, "[Truncated; use codemode to filter jobs]", ...links].join("\n");
}

export default function fastsh(pi: ExtensionAPI) {
  if (process.platform !== "win32") return;
  if (!existsSync(runner)) {
    pi.on("session_start", (_event, ctx) => ctx.ui.notify(`Fastsh unavailable at ${runner}; run bun run build in pi-fastsh. Keeping Pi Bash.`, "warning"));
    return;
  }
  const { operations, run, close } = createRunner();
  pi.on("session_shutdown", close);
  // Use Pi's own truncation, rendering, session environment and codemode output schema.
  const defineBash = (ops: BashOperations) => createBashToolDefinition(process.cwd(), {
    operations: ops,
    spawnHook: context => {
      const prefix = pi.getSettings().shellCommandPrefix;
      return prefix ? { ...context, command: `${prefix}\n${context.command}` } : context;
    },
  });
  const bash = defineBash(operations);
  const sessions = registerSessions(pi);
  pi.registerTool({
    ...bash,
    parameters: Type.Object({ ...bash.parameters.properties, raw }),
    description: `${bash.description} Fastsh groups numbered search hits by file and file lists by directory, and counts repeated log lines. Previews link to full output.${sessions ? " For live I/O use bash_session." : ""}`,
    async execute(call, args, signal, update, ctx) {
      if (useBrowserShell(args.command)) {
        const local = createLocalBashOperations({ shellPath: pi.getSettings().shellPath });
        return defineBash(local).execute(call, args, signal, update, ctx);
      }
      const preview_bytes = previewBytes(call, args.raw);
      if (!preview_bytes) return bash.execute(call, args, signal, update, ctx);
      // Keep the preview local to this invocation; parallel calls can finish out of order.
      let preview: string | undefined;
      const tool = defineBash({
        async exec(cmd, cwd, options) {
          const reply = await run({ cmd, preview_bytes }, cwd, options);
          const text = reply.previews?.[0];
          if (text) preview = reply.exitCode ? `${text}\n\nCommand exited with code ${reply.exitCode}` : text;
          return reply;
        },
      });
      const result = await tool.execute(call, args, signal, update, ctx);
      if (preview) result.content = [{ type: "text", text: preview }];
      return result;
    },
    promptSnippet: "Execute commands with Fastsh (POSIX-style built-ins and Windows programs)",
    promptGuidelines: [
      ...(bash.promptGuidelines ?? []),
      "For persistent agent-browser sessions, use bash with agent-browser as the first word, not bash_batch.",
    ],
  });
  pi.on("user_bash", event => useBrowserShell(event.command) ? undefined : { operations });
  pi.registerTool({
    name: "bash_batch", label: "Fastsh batch",
    promptSnippet: "Run independent commands in parallel with Fastsh",
    description: "Run independent commands in parallel in the Pi working directory. Returns jobs in input order with stdout, stderr and exit codes. Limit total JSON output to 8 MiB.",
    parameters: Type.Object({
      raw,
      cmds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 128 }),
      max_concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647, description: "Per-command timeout" })),
    }),
    outputSchema: batchOutput,
    async execute(call, { cmds, max_concurrency, timeout_ms, raw }, signal, _update, ctx) {
      const prefix = pi.getSettings().shellCommandPrefix;
      const commands = prefix ? cmds.map(cmd => `${prefix}\n${cmd}`) : cmds;
      const data: Buffer[] = [];
      let size = 0, error = "";
      const preview_bytes = previewBytes(call, raw);
      const { exitCode, previews } = await run({ cmds: commands, max_concurrency, timeout_ms, preview_bytes }, ctx.cwd, {
        signal,
        onStderr: chunk => { error = (error + chunk.toString()).slice(-4096); },
        onData: chunk => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) throw new Error("Fastsh batch exceeded 8 MiB; request less output");
          data.push(chunk);
        },
      });
      if (!size) throw new Error(error || `Fastsh batch exited with ${exitCode} without output`);
      const result: Static<typeof batchOutput> = JSON.parse(Buffer.concat(data).toString("utf8"));
      return {
        content: [{ type: "text", text: batchText(result, previews) }],
        structuredContent: result, details: undefined,
        isError: exitCode !== 0 || result.jobs.some(j => j.timed_out || j.exit_code !== 0),
      };
    },
  });
}

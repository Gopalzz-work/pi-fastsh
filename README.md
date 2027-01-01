# pi-fastsh

Run [Fastsh](https://github.com/qwinkletee/fastsh) in Pi on Windows without an MCP server. This extension replaces `bash` and handles `!` / `!!`. It adds `bash_batch` for parallel commands and, in a native build, `bash_session` for persistent Bash processes and interactive terminals.

## Install

Tested with Pi 1.12.0 on Windows x64. Use Git Bash for persistent shells. If you already have a copy in `~/.pi/agent/extensions/fastsh`, move it outside the extensions directory before enabling this package. Don't load both copies at once.

### Prebuilt Windows x64 (recommended)

Download [pi-fastsh-windows-x64.zip](https://github.com/Gopalzz-work/pi-fastsh/releases/latest/download/pi-fastsh-windows-x64.zip) and [SHA256SUMS.txt](https://github.com/Gopalzz-work/pi-fastsh/releases/latest/download/SHA256SUMS.txt) from the [latest release](https://github.com/Gopalzz-work/pi-fastsh/releases/latest). Choose the named ZIP, not GitHub's **Source code** archive. The ZIP includes the Fastsh CLI, worker, both session launchers, and `@xterm/headless`. No compiler, package manager, or separate Fastsh installation is required.

From the download directory in PowerShell:

```powershell
$zip = 'pi-fastsh-windows-x64.zip'
$expected = ((Get-Content .\SHA256SUMS.txt -Raw) -split '\s+')[0]
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw 'ZIP checksum mismatch' }
Expand-Archive $zip -DestinationPath "$HOME\pi-fastsh"
pi install "$HOME\pi-fastsh"
```

For Pi-Bolt, replace `pi` with `pi-bolt`. Keep the extracted folder in place and restart Pi or run `/reload`. The executables are unsigned. To upgrade, close Pi, replace the extracted folder with a freshly verified copy at the same path, and restart. To uninstall, run `pi remove "$HOME\pi-fastsh"` before deleting the folder.

### Full extension from source

Install [Bun](https://bun.sh/), Git, MinGW-w64 GCC (`gcc` on PATH), Rust via rustup with the MSVC toolchain, Visual Studio C++ Build Tools and the Windows SDK. In PowerShell:

```powershell
git clone https://github.com/Gopalzz-work/pi-fastsh.git
cd pi-fastsh
bun install --frozen-lockfile --ignore-scripts
bun run build
pi install .
```

For Pi-Bolt, use `pi-bolt install .` instead. This registers the directory in place: keep it after installation. Restart Pi or run `/reload`. Try `!pwd`, then ask Pi to run two commands with `bash_batch`. To remove the package, run `pi remove .` from the same directory (or `pi-bolt remove .`).

### CLI only, without compiling

If you already have [Fastsh 2.0.3](https://github.com/qwinkletee/fastsh/releases/tag/v2.0.3) installed, you can use the Git package directly:

```powershell
pi install git:github.com/Gopalzz-work/pi-fastsh
```

Git installs do not include native binaries. Without building, `bash` and `bash_batch` use a separate Fastsh process per call, without previews or `bash_session`. The extension checks `native/fastsh.exe` in the package first, then `bin/fastsh.exe` in Pi's agent directory, then `%LOCALAPPDATA%\fastsh\fastsh.exe`. It never searches the working directory or PATH for Fastsh. Without a runner Pi keeps its own Bash tool.

## Usage and permissions

All tools run as your user. Commands start in Pi's working directory, but absolute paths outside it are allowed by default. To opt into Fastsh's path checks, set `FASTSH_ROOT` before starting Pi. These checks do not sandbox external programs or Bash sessions. Permission extensions that only match `bash` should also cover `bash_batch` and `bash_session`.

You can call the tools directly or enable Pi's codemode for the JavaScript examples below. The extension doesn't change your Pi settings or require a Fastsh MCP entry.

```js
// Codemode: single and parallel commands. Non-zero exits are available as data.
const here = await tools.bash({ command: 'pwd', timeout: 5 }); // seconds
const batch = await tools.bash_batch({ cmds: ['pwd', 'node --version'], timeout_ms: 5000 });
return { here: here.output, jobs: batch.jobs };
```

## agent-browser on Windows

Start the `bash` command with `agent-browser` and reuse the same `--session` name on each call. Pi uses its normal Bash backend for these commands (also `!` / `!!`), because Fastsh's per-process Windows job would stop the browser daemon after every invocation. Close the named browser when finished. These calls do not produce Fastsh previews or metrics.

```bash
agent-browser --session my-task open about:blank
agent-browser --session my-task get url
agent-browser --session my-task close
```

`bash_batch`, commands starting with another word, and calls with `FASTSH_ROOT` set still use Fastsh. For a multi-step script in a persistent shell, use `bash_session` and keep that shell open for the browser's lifetime. To include the offline browser regression in `node test.mjs`, set `PI_TEST_AGENT_BROWSER=1` with agent-browser and Chrome installed and `FASTSH_ROOT` unset.

## Previews and local metrics

In the Fastsh dashboard select **Pi** or **All**, not **Terminal**. The worker records completed single commands and batches using Fastsh's local metrics API. It counts the original stream bytes versus preview bytes (including the backup notice), not Pi's display limits, batch labels, or filtering a script does later. Small or exact results normally show zero savings. Calls killed before completion may not appear. Set `FASTSH_NO_METRICS=1` before starting Pi to disable logging.

When the native worker is active, direct `bash` and `bash_batch` calls use selective previews by default:

- Starting in v0.2.0, the default uses reversible formatting. Plain numbered searches (`rg -n`, `grep -n`, `git grep -n`) show a `[file] path` header followed by each `line:match`. File lists (`rg --files`, `git ls-files`) put consecutive names under a `[dir] prefix/` header with two spaces of indentation. The order of records never changes.
- In recognized successful build, test and install logs, `[repeated N more times]` means the preceding line occurs N **additional** times, including its line ending. Different progress lines, test names, warnings and errors are not summarized away.
- Ordinary file reads, Git patches, failed commands, unsupported formats and detected structured logs pass through. The worker does not cut a preview to fit. Pi's own truncation limits still apply to the original output. Use `raw: true` to skip Fastsh previews for one call.
- Each preview includes a **Full output** path to the original combined streams. Fastsh stores these files under `%TEMP%` and periodically prunes them (six hours / 256 files). Backups can contain sensitive output; skip previews for sensitive commands. If saving fails, the extension keeps the normal result.
- Each command must produce 1 KiB–8 MiB. A reversible preview must save at least 128 bytes **and** 10% after its backup notice. The default preview budget is 16 KiB (`PI_FASTSH_PREVIEW_BYTES=2048` to `32768`). Before starting Pi, set `PI_FASTSH_COMPACT=0` to disable previews, or `PI_FASTSH_COMPACT=legacy` for v0.1.0 behavior, including lossy head/tail patches and build summaries. Metrics and previews are independent.
- Previews change only model-facing text. Codemode receives Pi's original structured output, not a summary; nested calls, `!` / `!!`, and live `bash_session` shells do not request previews. Live shells are not worker calls and do not contribute to Fastsh metrics.

## Native worker

The extension starts `native/fastsh-worker-v2.exe` lazily under the existing `session-job.exe` Windows Job Object launcher. It calls Fastsh 2.0.3's Rust run and batch functions directly, without starting a new Fastsh CLI for each command. Communication uses private stdin/stdout pipes, not an MCP server or a listening port. The first call pays the startup cost. External programs still have their own startup cost.

- Each worker serves one call at a time. Up to three workers per Pi extension instance can be retained. A worker is reused only for the same cwd and environment, including Pi session metadata. A command's shell variables and directory changes do not carry over. For persistent **shell state**, use `bash_session`.
- Timeout or cancellation discards that worker and its process tree, not neighboring calls. Failed requests are never automatically replayed. Workers stop after two idle minutes, at Pi session shutdown or reload, or when the parent exits.
- With three busy workers, further calls run via the stock CLI. On startup of a new worker, a missing launcher/worker or a newer modification time on the stock executable also selects the CLI. Fallback uses the selected CLI (`run` or `batch --stdin --json`). To force CLI mode start Pi with `PI_FASTSH_WORKER=0`. CLI fallback keeps stock Fastsh behavior: Terminal attribution and no Pi previews.
- The worker is a **separate, version-pinned build**. Updating the stock executable does not update the worker. Before rebuilding for another Fastsh release, review the pinned revision, internal API and CLI semantics in `native/build.mjs` and `native/worker.rs`. Do not rebuild the old revision to follow a newer executable.

### Rebuild and verify

Stop active workers before rebuilding. `bun run build` compiles both Windows launchers, verifies the pinned Fastsh 2.0.3 checkout under `.build/`, then builds the CLI and worker with Cargo's locked dependencies in a staging copy. No system installation is modified. The upstream license is in [native/LICENSE-fastsh](native/LICENSE-fastsh).

For development, install Node.js 22.19+ and PowerShell 7 (`pwsh`) in addition to the build tools. After building, run:

```powershell
bun run typecheck
bun run test:compact
bun run test
bun run test:cli
```

The offline integration tests load the package through the Pi SDK, isolate metrics and preview files in a temporary directory, and exercise both persistent and one-shot command execution. The codec tests expand 300 generated previews byte for byte. The worker tests compare raw, legacy and default output sizes on project commands and synthetic fixtures separately. These checks measure output fidelity and bytes, **not** model accuracy, token costs or task success. They don't send model requests.

## Persistent shells

Fastsh 2.0.3 buffers command output until completion. `bash_session` therefore uses the Bash executable selected by Pi (Git Bash here) with live pipes by default or a native Windows pseudoconsole with `pty: true`. Start without a command for a reusable shell, or supply a foreground command for a server, REPL or build. Keep servers in the foreground; do not append `&`.

```js
// Codemode call 1
const { id } = await tools.bash_session({ action: 'start' });
store('shell', id);
return await tools.bash_session({ action: 'write', id, input: 'n=42; echo ready\n', wait_for: 'ready' });
```

```js
// Codemode call 2
return await tools.bash_session({ action: 'write', id: load('shell'), input: 'echo "$n"; exit\n', wait_for: '@exit' });
```

## Interactive Windows ConPTY

Use a PTY when an application needs a real console, line editing, or cursor control. Windows 10 version 1809 or newer is required. The screen is accessed through tool calls, not a separate desktop window.

```js
// Codemode: start a shell; omit command to use interactive Git Bash.
const shell = await tools.bash_session({ action: 'start', pty: true, cols: 100, rows: 30, wait_for: 'pi$' });
store('tty', shell.id);
return shell;
```

```js
// Next call: send text, then keystrokes. A newline also sends Enter.
const id = load('tty');
return await tools.bash_session({ action: 'write', id, input: 'stty size', keys: ['Enter'], wait_for: '30 100' });
```

```js
const id = load('tty');
await tools.bash_session({ action: 'resize', id, cols: 120, rows: 40 });
return await tools.bash_session({ action: 'snapshot', id });
```

- For PowerShell add `command: 'pwsh -NoLogo -NoProfile'` at start and omit the Bash prompt wait.
- PTY `output` is the visible plain-text screen, not an append-only log. `cursor` uses zero-based x/y. Colors and control sequences are interpreted, not forwarded to Pi. Use pipes for build logs and exact output.
- `snapshot` reads the screen without consuming pending changes. `read` can wait for a screen update. A PTY may echo input: wait for distinctive output, not the command itself. `resize` confirms the console dimensions; the application may redraw afterward.
- `keys` accepts arrows (`Up`, `Down`, `Left`, `Right`), Enter, Tab, Shift+Tab, Escape, Space, Backspace, Delete, Insert, PageUp, PageDown, Home, End, F1–F12, Ctrl+A–Z and Alt+character. Send `keys: ['Ctrl+C']` to interrupt, or use `action: 'kill'` to stop the entire job. PTYs do not support `eof`; send Ctrl+D or exit as appropriate.
- Session commands and tool inputs can appear in Pi history. Never enter secrets in a tool call.

## Lifetime and limits

Use `list` to find IDs, `read` to drain pending output, `write` with `eof: true` to close stdin, or `kill` to stop a job. Only one read/write can wait per ID. `wait_for` matches literal text or `@exit`; `wait_ms` limits the wait, not process lifetime. Pipe reads and writes consume pending output. Both modes return at most the last 2,000 lines or 50 KiB. `truncated` signals loss. Up to 16 sessions are retained; completed jobs are evicted first. Sessions persist across calls and turns, not `/reload`, changing Pi sessions, or exiting. Stored IDs may outlive processes.

`session-job.exe` (pipes) and `session-pty.exe` (ConPTY) share the Windows Job Object launcher in `session-job.c` to clean up subprocesses when the job or Pi stops. The native ConPTY code is in `conpty.h`.

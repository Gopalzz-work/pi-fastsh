// Offline integration test: node test.mjs. No model requests, MCP or saved session.
import assert from 'node:assert/strict';
import { checkPreviews } from './preview-tests.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scratch = mkdtempSync(join(tmpdir(), 'pi-fastsh-test-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
process.env.FASTSH_METRICS_PATH = join(scratch, 'metrics.jsonl');
process.env.TEMP = process.env.TMP = scratch;
delete process.env.FASTSH_NO_METRICS;
delete process.env.PI_FASTSH_COMPACT;
delete process.env.PI_FASTSH_PREVIEW_BYTES;
if (process.argv.includes('--cli')) process.env.PI_FASTSH_WORKER = '0';
process.env.PI_CODING_AGENT_DIR = join(scratch, 'agent');
const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } =
  await import('@earendil-works/pi-coding-agent');
const packageArg = process.argv.indexOf('--package');
const cwd = packageArg < 0 ? fileURLToPath(new URL('.', import.meta.url)) : resolve(process.argv[packageArg + 1]);
const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'] });
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir: process.env.PI_CODING_AGENT_DIR, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
  additionalExtensionPaths: [cwd],
  extensionFactories: [createCodemodeExtension({ mode: 'on' })],
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const { session } = await createAgentSession({ cwd, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory() });
const call = (name, input, signal) => session.agent.state.tools.find(t => t.name === name).execute(crypto.randomUUID(), input, signal);
const live = async input => (await call('bash_session', input)).structuredContent;
async function code(code) {
  const result = await call('codemode', { code });
  assert.match(result.content[0].text, /Script completed/, JSON.stringify(result.content));
  return JSON.parse(result.content.at(-1).text);
}
try {
  await session.bindExtensions({});
  // Nested calls require a parent assistant turn. Keep it in memory only.
  session.agent.state.messages.push({ role: 'assistant', content: [], stopReason: 'toolUse', timestamp: Date.now() });
  for (const name of ['bash', 'bash_batch', 'bash_session']) assert(session.getCallableToolNames().includes(name));
  // Absolute executable paths outside the session cwd should work unless the
  // caller explicitly sets FASTSH_ROOT. Only change this test process's env.
  const inheritedRoot = process.env.FASTSH_ROOT;
  const command = `"${process.execPath.replaceAll('\\', '/')}" --version`;
  try {
    delete process.env.FASTSH_ROOT;
    const external = (await call('bash', { command })).structuredContent;
    assert.equal(external.exit_code, 0, external.output);
    assert.equal(external.output.trim(), process.version);
    const parallel = (await call('bash_batch', { cmds: [command] })).structuredContent;
    assert.equal(parallel.jobs[0].stdout.trim(), process.version);
    process.env.FASTSH_ROOT = cwd;
    const restricted = (await call('bash', { command })).structuredContent;
    assert.match(restricted.output, /blocked by --root/);
  } finally {
    if (inheritedRoot === undefined) delete process.env.FASTSH_ROOT;
    else process.env.FASTSH_ROOT = inheritedRoot;
  }
  // Probe the actual Rust parent of a native child, not just the TS pool.
  const bash = async command => (await call('bash', { command, timeout: 10 })).structuredContent;
  if (process.env.PI_TEST_AGENT_BROWSER === '1') {
    const browser = `agent-browser --session fastsh-test-${process.pid}`;
    try {
      const opened = await bash(`${browser} open about:blank && ${browser} eval 'document.title=123'`);
      assert.equal(opened.exit_code, 0, opened.output);
      const title = await bash(`${browser} get title`);
      assert.equal(title.output.trim(), '123', 'browser lost page between bash calls: ' + title.output);
      const button = await bash(`${browser} eval 'document.body.innerHTML="<button onclick=document.title=456>Test</button>"'`);
      assert.equal(button.exit_code, 0, button.output);
      const snapshot = await code(`return await tools.bash({command:${JSON.stringify(`${browser} snapshot -i`)}})`);
      assert.match(snapshot.output, /button.*Test/i);
      const ref = snapshot.output.match(/(?:ref=|@)(e\d+)/)?.[1];
      assert.ok(ref, snapshot.output);
      const click = await bash(`${browser} click @${ref}`);
      assert.equal(click.exit_code, 0, click.output);
      assert.equal((await bash(`${browser} get title`)).output.trim(), '456');
      console.log('PASS: agent-browser retains the page and clickable refs across bash and codemode calls');
    } finally {
      await bash(`${browser} close`);
    }
  }
  const probe = 'node -p process.ppid';
  const parent = async () => {
    const result = await bash(probe);
    assert.equal(result.exit_code, 0, result.output);
    assert.match(result.output.trim(), /^\d+$/);
    return Number(result.output.trim());
  };
  const persistent = process.env.PI_FASTSH_WORKER !== '0';
  if (persistent) {
    const log = 'sample build log 1234567890\n'.repeat(1000) + 'warning: check this\n';
    const dir = scratch.replaceAll('\\', '/');
    const build = `bun --cwd "${dir}" run build`;
    const fixture = (name, body) => writeFileSync(join(scratch, name), body);
    fixture('package.json', JSON.stringify({ scripts: { build: 'bun build.ts' } }));
    fixture('build.ts', `process.stdout.write(${JSON.stringify(log)})`);
    const events = () => readFileSync(process.env.FASTSH_METRICS_PATH, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const direct = await call('bash', { command: build });
    const text = direct.content[0].text;
    assert.equal(direct.structuredContent.exit_code, 0, text.slice(0, 300));
    assert.ok(direct.structuredContent.output.includes(log));
    assert.match(text.slice(0, 500), /repeated 999 more times/);
    assert.match(text, /warning: check this/);
    const backup = text.match(/Full output: (.+)\]/)[1];
    assert.equal(readFileSync(backup, 'utf8'), direct.structuredContent.output);
    const event = events().at(-1);
    assert.equal(event.client, 'pi');
    assert.equal(event.effective_raw_b, Buffer.byteLength(direct.structuredContent.output));
    assert.equal(event.sent_b, Buffer.byteLength(text));
    assert.ok(event.spilled && event.sent_b < 1000);
    const cli = join(cwd, 'native', 'fastsh.exe');
    const stats = JSON.parse(execFileSync(cli, ['stats', '--json'], { encoding: 'utf8' }));
    assert.equal(stats.totals.bytes_saved, event.effective_raw_b - event.sent_b);
    console.log(`Measured build: ${event.effective_raw_b} B -> ${event.sent_b} B; dashboard saved ${stats.totals.bytes_saved} B`);
    const raw = await call('bash', { command: build, raw: true });
    assert.ok(raw.content[0].text.includes(log));
    assert.equal(events().at(-1).spilled, false);
    const nested = await code(`return await tools.bash({command:${JSON.stringify(build)}})`);
    assert.ok(nested.output.includes(log));
    assert.equal(events().at(-1).spilled, false);
    const mixed = await call('bash_batch', { cmds: [build, 'echo untouched'] });
    assert.match(mixed.content[0].text.slice(0, 500), /repeated 999 more times/);
    assert.match(mixed.content[0].text, /untouched/);
    assert.ok(mixed.structuredContent.jobs[0].stdout.includes(log));
    assert.equal(events().at(-1).jobs, 2);
    assert.equal(events().at(-1).client, 'pi');
    assert.ok(events().at(-1).sent_b < 1000);
    const clipped = await call('bash_batch', { cmds: ['seq 1 3000', build] });
    assert.match(clipped.content[0].text.slice(-500), /\[2\] \[Fastsh preview. Full output:/);
    const nestedBatch = await code(`return await tools.bash_batch({cmds:[${JSON.stringify(build)}]})`);
    assert.ok(nestedBatch.jobs[0].stdout.includes(log));
    assert.equal(events().at(-1).spilled, false);
    fixture('log.txt', log);
    fixture('empty.txt', '');
    for (const command of [`cat "${dir}/log.txt"`, `rg --no-line-number sample "${dir}/log.txt"`]) {
      const exact = await call('bash', { command });
      assert.ok(exact.content[0].text.length >= 28000, exact.content[0].text.slice(0, 200));
      assert.equal(events().at(-1).spilled, false);
    }
    const patch = `git diff --no-index "${dir}/empty.txt" "${dir}/log.txt"`;
    const exactDiff = await call('bash', { command: patch });
    assert.equal(exactDiff.structuredContent.exit_code, 1);
    assert.ok(exactDiff.content[0].text.includes(exactDiff.structuredContent.output));
    assert.equal(events().at(-1).spilled, false);
    process.env.PI_FASTSH_COMPACT = 'legacy';
    const diff = await call('bash', { command: patch });
    assert.equal(diff.structuredContent.exit_code, 1);
    assert.ok(diff.content[0].text.length < 17000);
    assert.match(diff.content[0].text, /Full output: .*\][\s\S]*Command exited with code 1/);
    if (diff.structuredContent.output.includes('warning:')) assert.match(diff.content[0].text, /warning:/);
    process.env.PI_FASTSH_PREVIEW_BYTES = '4096';
    const capped = await call('bash', { command: `git diff --no-index "${dir}/empty.txt" "${dir}/log.txt"` });
    assert.ok(Buffer.byteLength(capped.content[0].text) < 4200);
    assert.match(capped.content[0].text, /Full output:/);
    delete process.env.PI_FASTSH_PREVIEW_BYTES;
    delete process.env.PI_FASTSH_COMPACT;
    await checkPreviews(call, code, scratch, build, events, cwd);
    for (const data of ['ok\n', JSON.stringify(Array(3000).fill('item'), null, 2), 'name,id\n' + 'row,1\n'.repeat(4000)]) {
      fixture('build.ts', `process.stdout.write(${JSON.stringify(data)})`);
      const result = await call('bash', { command: build });
      assert.ok(result.structuredContent.output.includes(data));
      assert.equal(events().at(-1).spilled, false);
    }
    fixture('build.ts', `process.stdout.write(${JSON.stringify(log)}); process.exit(2)`);
    const failed = await call('bash', { command: build });
    assert.equal(failed.structuredContent.exit_code, 2);
    assert.ok(failed.content[0].text.includes(log));
    process.env.PI_FASTSH_COMPACT = '0';
    fixture('build.ts', `process.stdout.write(${JSON.stringify(log)})`);
    assert.ok((await call('bash', { command: build })).content[0].text.includes(log));
    delete process.env.PI_FASTSH_COMPACT;
    const count = events().length;
    process.env.FASTSH_NO_METRICS = '1';
    await bash('echo private');
    assert.equal(events().length, count);
    delete process.env.FASTSH_NO_METRICS;
    console.log('PASS: selective previews, exact raw results, backups, Pi metrics and opt-outs');
  }
  const pid = await parent();
  assert.equal((await parent()) === pid, persistent, 'unexpected Fastsh worker reuse');
  const batchParent = async () => (await call('bash_batch', { cmds: [probe] })).structuredContent.jobs[0].stdout.trim();
  const batchPid = await batchParent();
  assert.equal((await batchParent()) === batchPid, persistent);
  const changed = await bash('export PI_TEST_LOCAL=secretMarker; cd native; echo "$PI_TEST_LOCAL"');
  assert.equal(changed.output.trim(), 'secretMarker');
  assert.equal((await bash('echo "<$PI_TEST_LOCAL>"; test -f index.ts')).output.trim(), '<>');
  assert.equal((await bash('test -f index.ts')).exit_code, 0);
  const multi = await bash("printf 'first\\n'\nprintf 'FSW1-你好' >&2; exit 17");
  assert.equal(multi.exit_code, 17);
  assert.equal(multi.output.trim(), 'first\nFSW1-你好');
  assert.equal((await bash('true')).output, '');
  const large = await bash('node -e "process.stdout.write(String(9).repeat(160000))"');
  assert.equal(large.output, '9'.repeat(160000));
  assert.equal((await bash('echo intact')).output.trim(), 'intact');
  const labels = Array.from({ length: 6 }, (_, i) => 'parallel-' + i);
  const parallel = await Promise.all(labels.map(label => bash('echo ' + label)));
  assert.deepEqual(parallel.map(r => r.output.trim()), labels);
  const run = await code(`return await tools.bash({command:'echo "$FASTSH_NO_METRICS"; exit 7'})`);
  assert.equal(run.output.trim(), process.env.FASTSH_NO_METRICS ?? '');
  assert.equal(run.exit_code, 7);
  const batch = await code(`return await tools.bash_batch({cmds:['echo first','exit 6']})`);
  assert.deepEqual(batch.jobs.map(job => job.exit_code), [0, 6]);
  assert.equal(batch.jobs[0].stdout.trim(), 'first');
  const shell = await code('const s=await tools.bash_session({action:"start"}); store("shell",s.id); return s');
  assert.equal(shell.state, 'running');
  const set = await code(`return await tools.bash_session({action:'write',id:load('shell'),input:'value=42; echo READY\\n',wait_for:'READY'})`);
  assert.match(set.output, /READY/);
  const end = await code(`return await tools.bash_session({action:'write',id:load('shell'),input:'echo $value; exit 4\\n',wait_for:'@exit'})`);
  assert.equal(end.output.trim(), '42');
  assert.equal(end.exit_code, 4);
  const { id, output } = await live({ action: 'start', command: 'echo started; sleep 8', wait_for: 'started' });
  assert.match(output, /started/);
  assert((await live({ action: 'list' })).sessions.some(job => job.id === id));
  assert((await live({ action: 'read', id, wait_for: '@exit', wait_ms: 30 })).timed_out);
  const killed = await live({ action: 'kill', id, wait_ms: 1500 });
  assert.equal(killed.state, 'exited');
  const beforeTimeout = await parent();
  const timeout = call('bash', { command: 'sleep 5', timeout: 0.1 });
  const neighbor = bash('sleep 0.2; echo survived');
  await assert.rejects(timeout, /timed out/);
  assert.equal((await neighbor).output.trim(), 'survived');
  assert.notEqual(await parent(), beforeTimeout);
  const controller = new AbortController();
  const pending = call('bash', { command: 'sleep 5' }, controller.signal);
  controller.abort();
  await assert.rejects(pending, /aborted/i);
  assert.equal((await bash('echo recovered')).output.trim(), 'recovered');
  // Native console via codemode: TTY, history recall and an OS-level resize.
  const pty = args => code('return await tools.bash_session(' + JSON.stringify(args) + ')');
  const term = await pty({ action: 'start', pty: true, cols: 80, rows: 24, wait_for: 'pi$' });
  assert.equal(term.pty, true);
  assert.match(term.output, /pi\$/);
  const send = args => pty({ action: 'write', id: term.id, wait_ms: 5000, ...args });
  const sizeCommand = 'test -t 0 && test -t 1 && stty size';
  const initial = await send({ input: sizeCommand, keys: ['Enter'], wait_for: '24 80\npi$' });
  assert.match(initial.output, /\n24 80\npi\$/);
  // Check history recall while the console is stable.
  const recalled = await send({ keys: ['Up'], wait_for: `24 80\npi$ ${sizeCommand}` });
  assert.ok(recalled.output.endsWith(`pi$ ${sizeCommand}`), recalled.output);
  const rerun = await send({ keys: ['Enter'], wait_for: '24 80\npi$' });
  assert.equal(rerun.timed_out, false, rerun.output);
  // Exercise resize in a separate application. Verify the size the child sees,
  // without racing keystrokes against readline's asynchronous console redraw.
  const probeSize = await pty({ action: 'start', pty: true, cols: 80, rows: 24,
    command: 'stty size; while [ "$(stty size)" = "24 80" ]; do sleep 0.05; done; stty size', wait_for: '24 80' });
  assert.match(probeSize.output, /24 80/);
  const resized = await pty({ action: 'resize', id: probeSize.id, cols: 93, rows: 26 });
  assert.deepEqual([resized.cols, resized.rows], [93, 26]);
  const measured = await pty({ action: 'read', id: probeSize.id, wait_for: '@exit' });
  assert.equal(measured.exit_code, 0, measured.output);
  assert.match(measured.output, /26 93/);
  const running = await send({ input: 'echo START; sleep 15\n', wait_for: '\nSTART' });
  assert.match(running.output, /\nSTART/);
  const interrupted = await send({ keys: ['Ctrl+C'], wait_for: 'pi$' });
  assert.equal(interrupted.timed_out, false);
  assert.equal(interrupted.state, 'running');
  // A redraw must erase previous text and leave no raw terminal controls.
  const redraw = await send({ input: "printf '\\e[2J\\e[H\\e[32mvalue-%s\\e[0m\\n' 42\n", wait_for: 'value-42' });
  assert.match(redraw.output, /^value-42/);
  const screen = await live({ action: 'snapshot', id: term.id });
  assert.match(screen.output, /^value-42/);
  assert.doesNotMatch(screen.output, /START/);
  assert.ok(!screen.output.includes('\x1b'));
  assert.equal(typeof screen.cursor.x, 'number');
  assert.equal((await send({ input: 'exit 7\n', wait_for: '@exit' })).exit_code, 7);
  const native = await live({ action: 'start', pty: true, cols: 101, command:
    `pwsh -NoLogo -NoProfile -Command '[Console]::IsInputRedirected; [Console]::WindowWidth'`, wait_for: '@exit' });
  assert.equal(native.exit_code, 0);
  assert.match(native.output, /False\s+101/);
  const killedPty = await live({ action: 'start', pty: true, command: 'echo ready; sleep 10', wait_for: 'ready' });
  assert.equal((await live({ action: 'kill', id: killedPty.id, wait_ms: 2000 })).state, 'exited');
  const remaining = await live({ action: 'start', pty: true });
  assert.equal(remaining.state, 'running');
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' });
  assert.deepEqual((await live({ action: 'list' })).sessions, []);
  console.log('PASS:', persistent ? 'worker reuse' : 'CLI fallback', 'isolation, framing, concurrency, cancellation, codemode, batch, pipes, ConPTY, cleanup');
} finally {
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
}

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Decode only the visible body, never consult the backup or structured data.
// Keep original line terminators, including mixed CRLF/LF and missing final LF.
function expand(body, kind) {
  let prefix = '', previous = '', result = '';
  for (const row of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (kind === 'log') {
      const count = row.match(/^\[repeated (\d+) more times\]\r?\n$/);
      if (count) result += previous.repeat(Number(count[1]));
      else { result += row; previous = row; }
    } else if (row.startsWith(`[${kind}] `)) {
      prefix = row.slice(kind.length + 3, -1) + (kind === 'file' ? ':' : '');
    } else if (kind === 'file') {
      assert.match(row, /^\d+:/);
      result += prefix + row;
    } else if (row.startsWith('  ')) {
      assert.ok(prefix);
      result += prefix + row.slice(2);
    } else {
      assert.equal(kind, 'dir');
      result += row;
    }
  }
  return result;
}

export async function checkPreviews(call, code, scratch, build, events, cwd) {
  const bash = (command, raw = false) => call('bash', { command, raw });
  const cases = [];
  async function compare(label, command, kind, expectFold) {
    process.env.PI_FASTSH_COMPACT = 'legacy';
    const legacy = await bash(command);
    delete process.env.PI_FASTSH_COMPACT;
    const result = await bash(command);
    const raw = result.structuredContent.output;
    const preview = result.content[0].text;
    assert.equal(result.structuredContent.exit_code, 0, raw.slice(0, 250));
    // Parallel searches may enumerate files in different orders across runs.
    // Check fidelity against this invocation, not the legacy invocation.
    assert.equal(legacy.structuredContent.exit_code, 0, label);
    assert.equal(Buffer.byteLength(legacy.structuredContent.output), Buffer.byteLength(raw), label);
    const event = events().at(-1);
    assert.equal(event.sent_b, Buffer.byteLength(preview), label);
    const footer = /\n\[Fastsh preview\. Full output: (.+)\]$/.exec(preview);
    if (expectFold !== undefined) assert.equal(Boolean(footer), expectFold, label + ': ' + preview.slice(0, 150));
    if (footer) {
      assert.equal(expand(preview.slice(0, footer.index), kind), raw, label);
      assert.equal(readFileSync(footer[1], 'utf8'), raw, label);
      assert.ok(event.sent_b <= event.effective_raw_b * 0.9);
      assert.ok(event.effective_raw_b - event.sent_b >= 128);
    } else assert.equal(preview, raw, label);
    cases.push({ label, raw: Buffer.byteLength(raw), legacy: Buffer.byteLength(legacy.content[0].text), sent: event.sent_b });
    return raw;
  }

  // Real project commands. Evaluate separately from deliberately redundant fixtures.
  const files = 'index.ts sessions.ts terminal.ts worker.ts process.ts';
  await compare('search const', `rg -n const ${files}`, 'file');
  await compare('search return', `rg -n return ${files}`, 'file');
  await compare('search imports', `rg -n import ${files}`, 'file');
  await compare('read source', 'cat index.ts', 'log', false);
  await compare('list native', 'rg --files native', 'dir', false);
  // The native build pins this source tree. Skip it when testing an extracted ZIP.
  const upstream = '.build/worker-v2.0.3/src';
  if (existsSync(join(cwd, upstream))) {
    await compare('list Fastsh sources', `rg --files ${upstream}`, 'dir', true);
    await compare('search public functions', `rg -n "pub fn" ${upstream}/metrics.rs ${upstream}/output.rs`, 'file', true);
  }
  const real = cases.length;

  const folder = join(scratch, 'components with spaces');
  mkdirSync(folder);
  const dir = folder.replaceAll('\\', '/');
  for (let i = 0; i < 24; i++) writeFileSync(join(folder, `widget-${i}.ts`), `const label = "你好:${i}:ok";\n`);
  // One hit per file must not be expanded into a longer report.
  await compare('unique paths', `rg -n label "${dir}"`, 'file', false);
  await compare('file list', `rg --files "${dir}"`, 'dir', true);
  const text = Array.from({ length: 25 }, (_, i) => `hit ${i}: α:β\t[dir] nested`).join('\r\n');
  writeFileSync(join(folder, 'widget-0.ts'), text);
  const search = `rg -n hit "${dir}"`;
  const raw = await compare('numbered matches', search, 'file', true);
  assert.equal((await bash(search, true)).content[0].text, raw);
  assert.equal(events().at(-1).spilled, false);
  assert.equal((await code(`return await tools.bash({command:${JSON.stringify(search)}})`)).output, raw);
  assert.equal(events().at(-1).spilled, false);
  const batch = await call('bash_batch', { cmds: [search, 'echo done'] });
  assert.equal(batch.structuredContent.jobs[0].stdout, raw);
  assert.match(batch.content[0].text, /\[file\].*widget-0\.ts/);
  assert.match(batch.content[0].text, /\[2\] echo done/);
  // rg --json includes elapsed time, so compare against this same call's raw data.
  const json = await bash(`rg --json -n hit "${dir}"`);
  assert.equal(json.structuredContent.exit_code, 0);
  assert.equal(json.content[0].text, json.structuredContent.output);
  assert.equal(events().at(-1).spilled, false);

  const small = 'checking same target 123456789\r\n'.repeat(45) + 'warning: keep\nerror: keep\nno final LF';
  const fixture = data => writeFileSync(join(scratch, 'build.ts'), `process.stdout.write(${JSON.stringify(data)})`);
  fixture(small);
  const smallRaw = await compare('short log', build, 'log', true);
  assert.ok(Buffer.byteLength(smallRaw) < 4096);
  fixture('x'.repeat(30).concat('\n').repeat(20));
  await compare('under 1 KiB', build, 'log', false);
  fixture('[repeated 5 more times]\n' + small);
  await compare('literal marker', build, 'log', false);
  fixture('same line\n'.repeat(500) + 'tail'.repeat(700));
  process.env.PI_FASTSH_PREVIEW_BYTES = '2048';
  await compare('over budget', build, 'log', false);
  delete process.env.PI_FASTSH_PREVIEW_BYTES;
  for (const [name, rows] of [['project', cases.slice(0, real)], ['fixtures', cases.slice(real)]]) {
    const sum = key => rows.reduce((n, r) => n + r[key], 0);
    console.log(`${name}: ${rows.length} checks; raw ${sum('raw')} B, legacy ${sum('legacy')} B, reversible ${sum('sent')} B`);
    console.table(rows);
  }
}

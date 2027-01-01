// Run with Bun from anywhere. Build only inside this package.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'bun';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const project = resolve(import.meta.dir, '..');
const root = join(project, '.build');
const source = join(root, 'worker-v2.0.3');
const stage = join(root, 'pi-worker-build');
const commit = 'ba28789c3605d7087f6aaf9346797e0a97bb319f';
function run(cwd, cmd, env = process.env, capture = false) {
  const result = spawnSync({ cmd, cwd, env, stderr: 'inherit', stdout: capture ? 'pipe' : 'inherit' });
  if (!result.success) throw new Error(`${cmd[0]} failed (${result.exitCode})`);
  return result.stdout?.toString().trim();
}
if (process.platform !== 'win32') throw new Error('Building pi-fastsh requires Windows');
const gcc = ['gcc', '-municode', '-Os', '-Wall', '-Wextra', '-s'];
run(project, [...gcc, 'session-job.c', '-o', 'session-job.exe']);
run(project, [...gcc, '-DFASTSH_PTY', '-D_WIN32_WINNT=0x0A00', 'session-job.c', '-o', 'session-pty.exe']);
mkdirSync(root, { recursive: true });
if (!existsSync(source)) {
  run(root, ['git', 'clone', '--depth', '1', '--branch', 'v2.0.3', 'https://github.com/qwinkletee/fastsh.git', source]);
}
const git = (...args) => run(source, ['git', ...args], process.env, true);
if (git('rev-parse', 'HEAD') !== commit || git('status', '--porcelain')) {
  throw new Error('Expected a clean Fastsh 2.0.3 checkout at ' + source);
}
mkdirSync(stage, { recursive: true });
for (const file of ['Cargo.toml', 'Cargo.lock', '.cargo', 'src', 'assets', 'build.rs', 'LICENSE', 'README.md', 'rust-toolchain.toml']) {
  cpSync(join(source, file), join(stage, file), { recursive: true });
}
// Avoid publishing absolute paths from panic messages. Encoded flags support
// spaces in Windows paths and replace upstream's target-specific rustflags.
const rustflags = [
  '-C', 'target-feature=+crt-static',
  `--remap-path-prefix=${homedir()}=/home/builder`,
  `--remap-path-prefix=${stage}=/src/fastsh`,
].join('\x1f');
// Separate Cargo targets: swapping main.rs in place can reuse the previous
// worker as the CLI when a restored source file has an older timestamp.
const manifest = join(stage, 'Cargo.toml');
writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('[package]', '[package]\nautobins = false') + `
[[bin]]
name = "fastsh"
path = "src/stock.rs"

[[bin]]
name = "fastsh-worker-v2"
path = "src/worker_main.rs"
`);
const main = join(stage, 'src/main.rs');
const original = readFileSync(main, 'utf8');
const signature = 'fn main() -> anyhow::Result<()> {';
if (original.split(signature).length !== 2) throw new Error('Unexpected Fastsh entry point');
copyFileSync(main, join(stage, 'src/stock.rs'));
writeFileSync(join(stage, 'src/worker_main.rs'), original.replace(signature, `mod pi_worker;
fn main() -> anyhow::Result<()> { pi_worker::serve() }
#[allow(dead_code)]
fn original_cli() -> anyhow::Result<()> {`));
copyFileSync(join(import.meta.dir, 'worker.rs'), join(stage, 'src/pi_worker.rs'));
copyFileSync(join(import.meta.dir, 'compact.rs'), join(stage, 'src/compact.rs'));
run(stage, ['cargo', 'build', '--bins', '--locked', '--release', '-j', '6'], {
  ...process.env, CARGO_TARGET_DIR: join(stage, 'target'), CARGO_ENCODED_RUSTFLAGS: rustflags,
  CARGO_PROFILE_RELEASE_LTO: 'off', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16',
  CARGO_PROFILE_RELEASE_OPT_LEVEL: '2',
});
const release = join(stage, 'target/release');
if (run(release, [join(release, 'fastsh.exe'), '--version'], process.env, true) !== 'fastsh 2.0.3') {
  throw new Error('Fastsh CLI verification failed');
}
for (const exe of ['fastsh.exe', 'fastsh-worker-v2.exe']) {
  copyFileSync(join(release, exe), join(import.meta.dir, exe));
}
// The worker may have linked first. Mark it as paired with this CLI.
const now = new Date();
utimesSync(join(import.meta.dir, 'fastsh-worker-v2.exe'), now, now);
console.log('Built fastsh-worker-v2.exe from Fastsh', commit);

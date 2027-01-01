// Run with Bun from anywhere. Build only inside this package.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const project = resolve(import.meta.dir, '..');
const root = join(project, '.build');
const source = join(root, 'worker-v2.0.3');
const stage = join(root, 'pi-worker-build');
const commit = 'ba28789c3605d7087f6aaf9346797e0a97bb319f';
function run(cwd, cmd, env = process.env, capture = false) {
  const result = Bun.spawnSync({ cmd, cwd, env, stderr: 'inherit', stdout: capture ? 'pipe' : 'inherit' });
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
function build(exe) {
  run(stage, ['cargo', 'build', '--locked', '--release', '-j', '6'], {
    ...process.env, CARGO_TARGET_DIR: join(stage, 'target'), CARGO_ENCODED_RUSTFLAGS: rustflags,
    CARGO_PROFILE_RELEASE_LTO: 'off', CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16',
    CARGO_PROFILE_RELEASE_OPT_LEVEL: '2',
  });
  copyFileSync(join(stage, 'target/release/fastsh.exe'), join(import.meta.dir, exe));
}
build('fastsh.exe');
// Fastsh is a binary crate. Reuse its internal shell modules and CLI helpers,
// swapping only the entry point in the generated build directory.
const main = join(stage, 'src/main.rs');
const original = readFileSync(main, 'utf8');
const signature = 'fn main() -> anyhow::Result<()> {';
if (original.split(signature).length !== 2) throw new Error('Unexpected Fastsh entry point');
writeFileSync(main, original.replace(signature, `mod pi_worker;
fn main() -> anyhow::Result<()> { pi_worker::serve() }
#[allow(dead_code)]
fn original_cli() -> anyhow::Result<()> {`));
copyFileSync(join(import.meta.dir, 'worker.rs'), join(stage, 'src/pi_worker.rs'));
build('fastsh-worker-v2.exe');
console.log('Built fastsh-worker-v2.exe from Fastsh', commit);

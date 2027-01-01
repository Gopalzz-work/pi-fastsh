//! Private Pi transport, compiled inside a staged copy of Fastsh 2.0.3.
//! One request at a time per process. Only the parent owns the command pipe.
//!
//! # Upgrading Fastsh
//! `fastsh-worker-v2.exe` embeds Fastsh's Rust engine. Updating `fastsh.exe` alone
//! does not bring upstream fixes or improvements into the persistent worker.
//! Before rebuilding, update the tag, checkout path and pinned commit in
//! `native/build.mjs`, then check this module against the new run and batch APIs.
//! Stop active workers. From the extension directory, run `bun native/build.mjs`
//! and `node test.mjs`. See `README.md` for prerequisites and CLI fallback tests.
#[path = "compact.rs"]
mod compact;
use super::{
    apply_cli_fetch_digest, metrics, output, resolve_cli_effective_cwd_from, resolve_cli_root,
    shell,
};
use output::{BudgetFrame, CutMode, ExactReadKind, FormattedOutput, OutputCodec};
use serde::Deserialize;
use std::io::{self, BufRead, Write};
use std::path::Path;

#[derive(Deserialize)]
#[serde(untagged)]
enum Request {
    Single {
        cmd: String,
        preview_bytes: Option<usize>,
    },
    Batch {
        cmds: Vec<String>,
        preview_bytes: Option<usize>,
        max_concurrency: Option<usize>,
        timeout_ms: Option<u64>,
    },
}

struct Reply {
    exit: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    previews: Vec<Option<String>>,
}

// Never replace the original streams. Previews are a separate, model-only channel.
fn structured(text: &str) -> bool {
    let text = text.trim_start();
    if text.starts_with(['{', '<', '"'])
        || text.starts_with("---\n")
        || (text.starts_with('[') && serde_json::from_str::<serde_json::Value>(text).is_ok())
    {
        return true;
    }
    // A delimited table, including CSV/TSV emitted by a custom build script.
    let mut rows = text.lines().filter(|s| !s.is_empty());
    let first = rows.next().unwrap_or_default();
    let second = rows.next().unwrap_or_default();
    [',', '\t', ';']
        .iter()
        .any(|&c| first.contains(c) && second.contains(c))
}

enum PreviewKind {
    Log,
    Patch,
}

fn preview_kind(cmd: &str, out: &shell::RunOutput) -> Option<PreviewKind> {
    // Fastsh classifies the last command. Don't fold unrelated earlier output.
    if cmd.contains([';', '\n'])
        || cmd.contains("||")
        || cmd
            .rsplit("&&")
            .skip(1)
            .any(|part| !part.trim_start().starts_with("cd "))
    {
        return None;
    }
    let lower = cmd.to_ascii_lowercase();
    if [
        "json",
        "csv",
        "tsv",
        "xml",
        "--format",
        "--reporter",
        "--raw",
        "--numstat",
        "--name-",
        "--binary",
        " -z",
    ]
    .iter()
    .any(|flag| lower.contains(flag))
    {
        return None;
    }
    match output::classify_command_codec(cmd) {
        OutputCodec::ExactRead {
            kind: ExactReadKind::Diff,
            ..
        } => {
            // git show can also return exact file contents. Require an actual patch.
            if !(0..=1).contains(&out.exit_code)
                || out.stderr.len() > 1024
                || !(out.stdout.starts_with("diff --git ") || out.stdout.starts_with("--- "))
            {
                return None;
            }
            Some(PreviewKind::Patch)
        }
        OutputCodec::BuildLog { .. } => Some(PreviewKind::Log),
        OutputCodec::Auto
            if matches!(
                lower.split_whitespace().next(),
                Some("bun" | "npm" | "pnpm" | "yarn" | "pip" | "pip3")
            ) && matches!(
                lower.split_whitespace().nth(1),
                Some("install" | "i" | "ci" | "add")
            ) && !cmd.contains(['|', ';', '&', '\n']) =>
        {
            Some(PreviewKind::Log)
        }
        _ => None,
    }
}

fn preview(cmd: &str, out: &shell::RunOutput, budget: Option<usize>) -> Option<String> {
    let budget = budget?.clamp(2048, 32768);
    let len = out.stdout.len() + out.stderr.len();
    if len < 1024
        || len > 8 * 1024 * 1024
        || out.raw_stdout_bytes.is_some()
        || out.timed_out
        || out.source_ref.is_some()
    {
        return None;
    }
    if std::env::var("PI_FASTSH_COMPACT").as_deref() != Ok("legacy") {
        return reversible_preview(cmd, out, budget);
    }
    legacy_preview(cmd, out, budget, len)
}

fn legacy_preview(cmd: &str, out: &shell::RunOutput, budget: usize, len: usize) -> Option<String> {
    if len <= budget.min(4096) {
        return None;
    }
    let diff = matches!(preview_kind(cmd, out)?, PreviewKind::Patch);
    if !diff && (out.exit_code != 0 || structured(&out.stdout) || structured(&out.stderr)) {
        return None;
    }
    let raw = format!("{}{}", out.stdout, out.stderr);
    if raw.contains('\0') {
        return None;
    }
    let folded;
    let body = if diff {
        &out.stdout
    } else {
        folded = output::fold_compact(&raw);
        &folded
    };
    // Keep short logs intact unless folding saves more than the backup notice.
    if len <= budget && body.len() + 512 >= len {
        return None;
    }
    // Never cut diagnostics out of the middle of a build. Keep Pi's usual result instead.
    if !diff
        && body.len() + 512 > budget
        && body.lines().any(|line| {
            let line = line.to_ascii_lowercase();
            ["error", "warn", "fail", "panic", "exception"]
                .iter()
                .any(|word| line.contains(word))
        })
    {
        return None;
    }
    let path = output::save_overflow_file(&raw).ok()?;
    // Keep Git's line-ending warnings visible even when the middle of a patch is cut.
    let diagnostics = if diff { out.stderr.as_str() } else { "" };
    let footer = format!(
        "\n{diagnostics}[Fastsh preview. Full output: {}]",
        path.display()
    );
    if footer.len() >= budget || (len <= budget && body.len() + footer.len() >= len) {
        return None;
    }
    Some(
        BudgetFrame {
            header: "",
            body,
            footer: &footer,
        }
        .render(budget, CutMode::HeadTail),
    )
}

fn reversible_preview(cmd: &str, out: &shell::RunOutput, budget: usize) -> Option<String> {
    if out.exit_code != 0 {
        return None;
    }
    let kind = match compact::command(cmd) {
        Some(kind) if out.stderr.is_empty() => kind,
        None if !cmd.contains(['|', '&', '>', '<', '$', '`'])
            && matches!(preview_kind(cmd, out), Some(PreviewKind::Log))
            && !structured(&out.stdout)
            && !structured(&out.stderr) =>
        {
            compact::Kind::Log
        }
        _ => return None,
    };
    let raw = format!("{}{}", out.stdout, out.stderr);
    let mut body = compact::fold(kind, &raw, budget)?;
    // Pi's normal line limit still applies. Don't turn a clipped preview into
    // the only visible version of a match or a diagnostic.
    if body.lines().count() >= 2000 {
        return None;
    }
    let path = output::save_overflow_file(&raw).ok()?;
    body.push_str(&format!(
        "\n[Fastsh preview. Full output: {}]",
        path.display()
    ));
    if body.len() > budget || body.len() + compact::minimum_saving(raw.len()) > raw.len() {
        let _ = std::fs::remove_file(path);
        return None;
    }
    Some(body)
}

fn measure(raw_bytes: usize, sent_bytes: usize, spilled: bool) -> FormattedOutput {
    FormattedOutput {
        text: String::new(),
        raw_bytes,
        sent_bytes,
        spilled,
    }
}

async fn execute(request: Request) -> anyhow::Result<Reply> {
    // Re-evaluate the same optional root boundary as the upstream CLI, per call.
    let root = resolve_cli_root(None)?;
    let cwd = resolve_cli_effective_cwd_from(None, root.as_deref(), &std::env::current_dir()?);
    match request {
        Request::Single { cmd, preview_bytes } => {
            let mut out = shell::run_cli_command_with_root_and_stdin(
                &cmd,
                cwd.as_deref().map(Path::new),
                root.as_deref(),
                None,
                shell::CliStdinMode::Disabled,
            )
            .await?;
            let raw = apply_cli_fetch_digest(&mut out);
            let text = preview(&cmd, &out, preview_bytes);
            if metrics::metrics_enabled() {
                let size = out
                    .raw_stdout_bytes
                    .as_ref()
                    .map_or(out.stdout.len(), Vec::len)
                    + out.stderr.len();
                let measured = measure(
                    raw.max(size),
                    text.as_ref().map_or(size, String::len),
                    text.is_some(),
                );
                metrics::record_event(&metrics::build_run_event(
                    "pi",
                    "run",
                    &cmd,
                    cwd.as_deref(),
                    &out,
                    &measured,
                ));
            }
            Ok(Reply {
                exit: out.exit_code,
                previews: vec![text],
                stdout: out
                    .raw_stdout_bytes
                    .unwrap_or_else(|| out.stdout.into_bytes()),
                stderr: out.stderr.into_bytes(),
            })
        }
        Request::Batch {
            cmds,
            preview_bytes,
            max_concurrency,
            timeout_ms,
        } => {
            let jobs: Vec<_> = cmds
                .into_iter()
                .map(|cmd| shell::BatchJob {
                    id: None,
                    cmd,
                    cwd: cwd.clone(),
                    timeout_ms,
                    after: vec![],
                    after_any: vec![],
                    reserve_output_bytes: None,
                })
                .collect();
            let batch =
                shell::run_batch_with_root(jobs.clone(), max_concurrency, root.as_deref()).await;
            let mut exit = 0;
            for result in &batch.results {
                match result {
                    Ok(job) if job.timed_out => {
                        exit = 124;
                        break;
                    }
                    Ok(job) if exit == 0 => exit = job.exit_code,
                    Err(_) if exit == 0 => exit = 1,
                    _ => {}
                }
            }
            let mut raw = 0;
            let mut sent = 0;
            let mut previews = Vec::with_capacity(jobs.len());
            for (job, result) in jobs.iter().zip(&batch.results) {
                let (size, text) = match result {
                    Ok(out) => (
                        out.stdout.len() + out.stderr.len(),
                        preview(&job.cmd, out, preview_bytes),
                    ),
                    Err(err) => (err.len(), None),
                };
                raw += size;
                sent += text.as_ref().map_or(size, String::len);
                previews.push(text);
            }
            if metrics::metrics_enabled() {
                let measured = measure(raw, sent, previews.iter().any(Option::is_some));
                metrics::record_event(&metrics::build_batch_event(
                    "pi", "batch", &jobs, &batch, &measured,
                ));
            }
            Ok(Reply {
                exit,
                previews,
                stdout: serde_json::to_vec(&batch.to_json(&jobs))?,
                stderr: vec![],
            })
        }
    }
}

pub fn serve() -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = String::new();
    loop {
        line.clear();
        if input.read_line(&mut line)? == 0 {
            break;
        }
        let request = serde_json::from_str(&line)?;
        let reply = runtime
            .block_on(execute(request))
            .unwrap_or_else(|err| Reply {
                exit: 1,
                previews: vec![],
                stdout: vec![],
                stderr: format!("Error: {err:#}\n").into_bytes(),
            });
        // Fixed-size little-endian header; arbitrary binary data cannot delimit replies.
        let previews = if reply.previews.iter().any(Option::is_some) {
            serde_json::to_vec(&reply.previews)?
        } else {
            vec![]
        };
        let mut header = [0u8; 20];
        header[..4].copy_from_slice(b"FSW2");
        header[4..8].copy_from_slice(&reply.exit.to_le_bytes());
        header[8..12].copy_from_slice(&u32::try_from(reply.stdout.len())?.to_le_bytes());
        header[12..16].copy_from_slice(&u32::try_from(reply.stderr.len())?.to_le_bytes());
        header[16..].copy_from_slice(&u32::try_from(previews.len())?.to_le_bytes());
        output.write_all(&header)?;
        output.write_all(&reply.stdout)?;
        output.write_all(&reply.stderr)?;
        output.write_all(&previews)?;
        output.flush()?;
    }
    Ok(())
}

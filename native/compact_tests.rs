//! Standalone codec tests: `bun run test:compact` on Windows.
mod compact;
use compact::{command, fold, Kind};

#[test]
fn reject_ambiguous_formats() {
    for cmd in [
        "cat logs.txt",
        "rg --json -n a",
        "rg -n -C 3 a",
        "rg -n x | sort",
        "rg --files -0",
        "git ls-files -s",
        "git diff",
        "grep -n a; ls",
    ] {
        assert!(command(cmd).is_none(), "{cmd}");
    }
    for cmd in ["rg -n hello", "grep -n foo *.txt", "git grep -n bar"] {
        assert!(matches!(command(cmd), Some(Kind::Matches)));
    }
    for cmd in ["git ls-files", "rg --files"] {
        assert!(matches!(command(cmd), Some(Kind::Paths)));
    }
    let matches = "src/some/long/module/file.rs:1:source\n".repeat(100);
    for invalid in [
        "--\n",
        "1:2:column\n",
        "file:x:text\n",
        "file:1:\x1b[33m\n",
        "file:2:a\rb\n",
    ] {
        assert!(fold(Kind::Matches, &(matches.clone() + invalid), 16384).is_none());
    }
    assert!(fold(Kind::Matches, &matches, 80).is_none());
    assert!(fold(Kind::Paths, &"[dir] not a header/path\n".repeat(100), 4096).is_none());
    assert!(fold(Kind::Log, &"[repeated 123 more times]\n".repeat(100), 4096).is_none());
}

// Independently expand visible records, with no access to a spill or the original.
fn expand(kind: Kind, body: &str) -> String {
    let mut prefix = "";
    let mut previous = "";
    let mut output = String::new();
    for row in body.split_inclusive('\n') {
        match kind {
            Kind::Log => {
                if let Some(n) = row.strip_prefix("[repeated ") {
                    output
                        .push_str(&previous.repeat(n.split_once(' ').unwrap().0.parse().unwrap()));
                } else {
                    previous = row;
                    output.push_str(row);
                }
            }
            Kind::Matches if row.starts_with("[file] ") => {
                prefix = row[7..].strip_suffix('\n').unwrap()
            }
            Kind::Matches => {
                output.push_str(prefix);
                output.push(':');
                output.push_str(row);
            }
            Kind::Paths if row.starts_with("[dir] ") => {
                prefix = row[6..].strip_suffix('\n').unwrap()
            }
            Kind::Paths => {
                if let Some(name) = row.strip_prefix("  ") {
                    output.push_str(prefix);
                    output.push_str(name);
                } else {
                    output.push_str(row);
                }
            }
        }
    }
    output
}

#[test]
fn round_trip_300_outputs() {
    for sample in 0..100 {
        let mut hits = String::new();
        let mut files = String::new();
        let mut log = String::new();
        for run in 0..4 {
            let eol = if (sample + run) % 2 == 0 {
                "\n"
            } else {
                "\r\n"
            };
            let dir = if run % 2 == 0 {
                "C:\\project with spaces\\模块\\"
            } else {
                "src/components/日本語/"
            };
            files.push_str("README.md\n");
            for i in 0..(10 + sample % 37) {
                hits.push_str(&format!("{dir}file.ts:{i}:  [file] text:45:α\t {eol}"));
                files.push_str(&format!("{dir}item {i}.ts{eol}"));
                log.push_str(&format!("building component {run} / {sample}  {eol}"));
            }
            log.push_str("warning: preserve this\n");
        }
        for (kind, mut raw) in [
            (Kind::Matches, hits),
            (Kind::Paths, files),
            (Kind::Log, log),
        ] {
            if sample % 3 == 0 {
                raw.truncate(raw.trim_end_matches(['\r', '\n']).len());
            }
            let body = fold(kind, &raw, 16384).expect("expected a shorter representation");
            assert_eq!(expand(kind, &body), raw);
        }
    }
}

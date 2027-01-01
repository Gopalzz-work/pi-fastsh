//! Reversible preview bodies. Never sort, trim, or cut records to fit a budget.
use std::fmt::Write;

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Matches,
    Paths,
    Log,
}

// Only recognize plain, single-command output. In particular, don't interpret a
// pipe's output, a grep context separator, or an alternate machine format.
pub fn command(cmd: &str) -> Option<Kind> {
    if cmd.contains(['|', '&', ';', '\n', '>', '<', '`', '$']) {
        return None;
    }
    let mut words = cmd.split_ascii_whitespace();
    let tool = match words.next()? {
        "git" => words.next()?,
        name @ ("rg" | "grep") => name,
        _ => return None,
    };
    let mut kind = match tool {
        "ls-files" => Kind::Paths,
        "grep" | "rg" => Kind::Matches,
        _ => return None,
    };
    let mut numbered = false;
    for word in words.take_while(|w| *w != "--") {
        match word {
            "--files" if tool == "rg" => kind = Kind::Paths,
            "-n" | "--line-number" => numbered = true,
            "-H" | "--with-filename" | "-i" | "-F" | "-w" | "-g" | "--glob" | "--hidden"
            | "--no-heading" | "--color=never" | "--fixed-strings" | "--ignore-case" => {}
            _ if word.starts_with('-') => return None,
            _ => {}
        }
    }
    (kind == Kind::Paths || numbered).then_some(kind)
}

fn split_match(line: &str) -> Option<(&str, &str)> {
    // The drive letter is the only colon allowed in a Windows filename. Never
    // search the matched source text for a later, more plausible separator.
    let drive = line.as_bytes().get(1) == Some(&b':')
        && line.as_bytes()[0].is_ascii_alphabetic()
        && matches!(line.as_bytes().get(2), Some(b'/' | b'\\'));
    let start = if drive { 2 } else { 0 };
    let colon = start + line[start..].find(':')?;
    let path = &line[..colon];
    let rest = &line[colon + 1..];
    let (number, _) = rest.split_once(':')?;
    if path.trim().is_empty()
        || path.bytes().all(|b| b.is_ascii_digit())
        || number.is_empty()
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((path, rest))
}

pub fn fold(kind: Kind, raw: &str, budget: usize) -> Option<String> {
    if raw
        .bytes()
        .any(|b| b.is_ascii_control() && !matches!(b, b'\n' | b'\r' | b'\t'))
    {
        return None;
    }
    let mut body = String::with_capacity(raw.len().min(budget));
    let mut rows = raw.split_inclusive('\n').peekable();
    let mut previous = "";
    while let Some(row) = rows.next() {
        let line = row
            .strip_suffix("\r\n")
            .or_else(|| row.strip_suffix('\n'))
            .unwrap_or(row);
        let ending = &row[line.len()..];
        if line.contains('\r') {
            return None;
        }
        if kind == Kind::Log {
            if line.starts_with("[repeated ") {
                return None;
            }
            body.push_str(row);
            let mut extra = 0;
            while rows.next_if_eq(&row).is_some() {
                extra += 1;
            }
            if extra > 0 {
                let marker = format!("[repeated {extra} more times]{ending}");
                if marker.len() < row.len() * extra {
                    body.push_str(&marker);
                } else {
                    body.push_str(&row.repeat(extra));
                }
            }
        } else {
            let (label, path, tail) = if kind == Kind::Matches {
                let (path, tail) = split_match(line)?;
                ("file", path, tail)
            } else {
                if line.starts_with(['"', ' ', '\t', '[']) || line.contains('\t') {
                    return None;
                }
                let Some(end) = line.rfind(['/', '\\']) else {
                    previous = "";
                    body.push_str(row);
                    if body.len() > budget {
                        return None;
                    }
                    continue;
                };
                ("dir", &line[..=end], &line[end + 1..])
            };
            if previous != path {
                writeln!(body, "[{label}] {path}").ok()?;
                previous = path;
            }
            if kind == Kind::Paths {
                body.push_str("  ");
            }
            body.push_str(tail);
            body.push_str(ending);
        }
        if body.len() > budget {
            return None;
        }
    }
    // Avoid a spill for marginal wins. The worker also charges the actual footer.
    (body.len() + minimum_saving(raw.len()) < raw.len()).then_some(body)
}

pub fn minimum_saving(bytes: usize) -> usize {
    128.max(bytes.div_ceil(10))
}

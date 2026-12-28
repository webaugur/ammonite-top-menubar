// Shared MAC metadata stored as comments in OpenSSH client configuration.
// Format, inside a concrete Host block:   # ammonite-mac f8:b1:56:cc:79:14
#![allow(dead_code)]

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConfigBlock {
    pub file: PathBuf,
    pub line: usize,
    pub aliases: Vec<String>,
    pub hostname: Option<String>,
    pub mac: Option<String>,
    pub mac_line: Option<usize>,
}

impl ConfigBlock {
    pub fn has_alias(&self, name: &str) -> bool {
        self.aliases.iter().any(|a| a.eq_ignore_ascii_case(name))
    }
    pub fn address(&self) -> String {
        self.hostname
            .clone()
            .unwrap_or_else(|| self.aliases.first().cloned().unwrap_or_default())
    }
}

pub fn normalize(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let sep = if raw.contains('-') && !raw.contains(':') {
        '-'
    } else {
        ':'
    };
    let parts: Vec<&str> = raw.split(sep).collect();
    if parts.len() != 6 {
        return None;
    }
    let mut out = Vec::new();
    for p in parts {
        if p.len() != 2 || !p.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        out.push(p.to_ascii_lowercase());
    }
    let s = out.join(":");
    if s == "00:00:00:00:00:00" || s == "ff:ff:ff:ff:ff:ff" {
        return None;
    }
    Some(s)
}

pub fn parse_mac_comment(line: &str) -> Option<String> {
    let rest = line.trim().strip_prefix('#')?.trim_start();
    let mut words = rest.split_whitespace();
    if words.next()? != "ammonite-mac" {
        return None;
    }
    let mac = normalize(words.next()?)?;
    if words.next().is_some() {
        return None;
    }
    Some(mac)
}

fn directive(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let idx = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let key = line[..idx].to_ascii_lowercase();
    let mut rest = line[idx..].trim_start();
    if let Some(r) = rest.strip_prefix('=') {
        rest = r.trim_start();
    }
    let mut args = Vec::new();
    for word in rest.split_whitespace() {
        if word.starts_with('#') {
            break;
        }
        args.push(word.replace('"', ""));
    }
    Some((key, args))
}

pub fn wild(pattern: &str, s: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = s.chars().collect();
    let (mut i, mut j) = (0, 0);
    let mut star = None;
    let mut mark = 0;
    while j < s.len() {
        if i < p.len() && (p[i] == '?' || p[i] == s[j]) {
            i += 1;
            j += 1;
        } else if i < p.len() && p[i] == '*' {
            star = Some(i);
            i += 1;
            mark = j;
        } else if let Some(k) = star {
            i = k + 1;
            mark += 1;
            j = mark;
        } else {
            return false;
        }
    }
    while i < p.len() && p[i] == '*' {
        i += 1;
    }
    i == p.len()
}

fn includes(dir: &Path, home: &Path, pattern: &str) -> Vec<PathBuf> {
    let p = if let Some(r) = pattern.strip_prefix("~/") {
        home.join(r)
    } else {
        let p = PathBuf::from(pattern);
        if p.is_absolute() {
            p
        } else {
            dir.join(p)
        }
    };
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.contains(['*', '?']) {
        let parent = p.parent().unwrap_or(dir);
        let mut out: Vec<PathBuf> = fs::read_dir(parent)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| wild(&name, &e.file_name().to_string_lossy()))
            .map(|e| e.path())
            .collect();
        out.sort();
        out
    } else {
        vec![p]
    }
}

pub fn read_blocks(config: &Path, home: &Path) -> Vec<ConfigBlock> {
    let dir = config.parent().unwrap_or(Path::new("."));
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    read_file(config, dir, home, 0, &mut seen, &mut out);
    out
}

fn read_file(
    path: &Path,
    dir: &Path,
    home: &Path,
    depth: usize,
    seen: &mut HashSet<PathBuf>,
    out: &mut Vec<ConfigBlock>,
) {
    if depth > 8 || !seen.insert(path.to_path_buf()) {
        return;
    }
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let mut current: Option<usize> = None;
    for (i, line) in text.lines().enumerate() {
        if let Some(mac) = parse_mac_comment(line) {
            if let Some(c) = current {
                if out[c].mac.is_none() {
                    out[c].mac = Some(mac);
                    out[c].mac_line = Some(i);
                }
            }
            continue;
        }
        let Some((key, args)) = directive(line) else {
            continue;
        };
        match key.as_str() {
            "host" => {
                let aliases: Vec<String> = args
                    .into_iter()
                    .filter(|a| !a.is_empty() && !a.contains(['*', '?']) && !a.starts_with('!'))
                    .collect();
                if aliases.is_empty() {
                    current = None;
                } else {
                    out.push(ConfigBlock {
                        file: path.to_path_buf(),
                        line: i,
                        aliases,
                        ..Default::default()
                    });
                    current = Some(out.len() - 1);
                }
            }
            "match" => current = None,
            "hostname" => {
                if let Some(c) = current {
                    if out[c].hostname.is_none() {
                        out[c].hostname = args.first().cloned();
                    }
                }
            }
            "include" => {
                for a in args {
                    for p in includes(dir, home, &a) {
                        read_file(&p, dir, home, depth + 1, seen, out);
                    }
                }
            }
            _ => {}
        }
    }
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// Store a MAC for the block identified by its file and aliases.
/// expected=None only adds a MAC when none is stored.
/// expected=Some(old) replaces old only after the user approved the change.
pub fn write_mac(
    config: &Path,
    home: &Path,
    block: &ConfigBlock,
    mac: &str,
    expected: Option<&str>,
) -> Result<(), String> {
    let mac = normalize(mac).ok_or_else(|| format!("Invalid MAC address: {mac}"))?;
    let target = fs::canonicalize(&block.file)
        .map_err(|e| format!("Cannot open {}: {e}", block.file.display()))?;
    let parent = target
        .parent()
        .ok_or("SSH config has no parent directory")?;
    let lock = File::open(parent).map_err(|e| format!("Cannot lock SSH config: {e}"))?;
    lock.lock()
        .map_err(|e| format!("Cannot lock SSH config: {e}"))?;

    let blocks = read_blocks(config, home);
    let current = blocks
        .iter()
        .find(|b| b.file == block.file && b.line == block.line && b.aliases == block.aliases)
        .or_else(|| {
            blocks
                .iter()
                .find(|b| b.file == block.file && b.aliases == block.aliases)
        })
        .ok_or("The SSH config host entry changed. Refresh and try again.")?;

    if current.mac.as_deref() == Some(mac.as_str()) {
        return Ok(());
    }
    if let Some(old) = &current.mac {
        if expected.and_then(normalize).as_deref() != Some(old.as_str()) {
            return Err(format!(
                "Hardware changed for {}: stored MAC {old}, observed MAC {mac}. The stored MAC was not changed.",
                current.aliases[0]
            ));
        }
    }

    let original = fs::read_to_string(&target)
        .map_err(|e| format!("Cannot read {}: {e}", target.display()))?;
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    let mut lines: Vec<String> = original.split_inclusive('\n').map(str::to_string).collect();
    if current.line >= lines.len() {
        return Err("SSH config changed while saving the MAC address.".into());
    }
    if let Some(i) = current.mac_line {
        let line = &lines[i];
        let indent: String = line
            .chars()
            .take_while(|c| *c == ' ' || *c == '\t')
            .collect();
        let ending = if line.ends_with("\r\n") {
            "\r\n"
        } else if line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        lines[i] = format!("{indent}# ammonite-mac {mac}{ending}");
    } else {
        let header = &lines[current.line];
        let ending = if header.ends_with("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        // Match the indentation used by the following option, if any.
        let mut indent = "  ".to_string();
        if let Some(next) = lines.get(current.line + 1) {
            let ws: String = next
                .chars()
                .take_while(|c| *c == ' ' || *c == '\t')
                .collect();
            if !ws.is_empty() && !next.trim().is_empty() {
                indent = ws;
            }
        }
        let new_line = if header.ends_with('\n') {
            format!("{indent}# ammonite-mac {mac}{ending}")
        } else {
            lines[current.line].push('\n');
            format!("{indent}# ammonite-mac {mac}")
        };
        lines.insert(current.line + 1, new_line);
    }
    let updated = lines.concat();

    let mode = meta.permissions().mode() & 0o7777;
    let mut last_err = String::new();
    for _ in 0..20 {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(".ammonite-mac-{}-{n}.tmp", std::process::id()));
        let mut f = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)
        {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                last_err = e.to_string();
                continue;
            }
            Err(e) => return Err(format!("Cannot write SSH config: {e}")),
        };
        let result = (|| -> std::io::Result<()> {
            f.set_permissions(fs::Permissions::from_mode(mode))?;
            f.write_all(updated.as_bytes())?;
            f.sync_all()?;
            if fs::read_to_string(&target)? != original {
                return Err(std::io::Error::other("SSH config changed while saving"));
            }
            fs::rename(&tmp, &target)?;
            let _ = lock.sync_all();
            Ok(())
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp);
            return Err(format!(
                "Cannot save MAC address to {}: {e}",
                target.display()
            ));
        }
        return Ok(());
    }
    Err(format!(
        "Cannot create temporary SSH config file: {last_err}"
    ))
}

/// Look up a previously learned MAC in the Wake menu's legacy state file.
pub fn legacy_mac(state: &Path, names: &[String]) -> Option<(String, Option<String>)> {
    let data = fs::read(state).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&data).ok()?;
    for section in ["by_id", "by_ip"] {
        let Some(map) = v.get(section).and_then(|m| m.as_object()) else {
            continue;
        };
        for name in names {
            let entry = map.get(name).or_else(|| {
                map.iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(name))
                    .map(|(_, e)| e)
            });
            if let Some(e) = entry {
                if let Some(mac) = e.get("mac").and_then(|m| m.as_str()).and_then(normalize) {
                    let brd = e
                        .get("broadcast")
                        .and_then(|b| b.as_str())
                        .map(str::to_string);
                    return Some((mac, brd));
                }
            }
        }
    }
    None
}

// Wake-on-LAN host discovery, MAC learning/persistence, and async magic packet sender.
// Reads ~/.ssh/config (including Include directives), filters to LAN hosts, learns
// MAC addresses from `ip -4 neigh show` into ~/.local/state/ammonite/wake-hosts.json,
// and sends multiple UDP port 9 magic packets without blocking the caller.
// SPDX-License-Identifier: GPL-3.0-or-later

use crate::mac_config;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::net::{Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const DEFAULT_WAKE_PACKETS: u8 = 5;
pub const DEFAULT_WAKE_SPACING_MS: u64 = 350;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WakeHost {
    pub id: String,
    pub name: String,
    pub ip: Option<String>,
    pub mac: Option<String>,
    pub broadcast: Option<String>,
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WakeResult {
    pub ok: bool,
    pub host: String,
    pub mac: Option<String>,
    pub broadcast: Option<String>,
    pub packets: u8,
    pub dry_run: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
struct PersistedEntry {
    mac: String,
    #[serde(default)]
    ip: Option<String>,
    #[serde(default)]
    broadcast: Option<String>,
    #[serde(default)]
    iface: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistedState {
    #[serde(default)]
    by_id: BTreeMap<String, PersistedEntry>,
    #[serde(default)]
    by_ip: BTreeMap<String, PersistedEntry>,
}

#[derive(Debug, Clone)]
pub struct LocalIface {
    #[allow(dead_code)]
    pub iface: String,
    pub ip: Ipv4Addr,
    pub prefix: u8,
    pub broadcast: Option<Ipv4Addr>,
}

#[derive(Debug, Clone)]
struct RawSshBlock {
    aliases: Vec<String>,
    hostname: Option<String>,
}

pub fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

fn expand_tilde(path_str: &str, home: &Path) -> PathBuf {
    if let Some(rest) = path_str.strip_prefix("~/") {
        home.join(rest)
    } else if path_str == "~" {
        home.to_path_buf()
    } else {
        PathBuf::from(path_str)
    }
}

fn strip_ssh_comment(line: &str) -> &str {
    match line.find('#') {
        Some(idx) => &line[..idx],
        None => line,
    }
}

fn split_ssh_directive(line: &str) -> Option<(String, Vec<String>)> {
    let trimmed = strip_ssh_comment(line).trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut first_eq_split = false;
    for ch in trimmed.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes
            && (ch.is_whitespace() || (ch == '=' && !first_eq_split && parts.is_empty()))
        {
            if ch == '=' {
                first_eq_split = true;
            }
            if !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    if parts.len() < 2 {
        return None;
    }
    let key = parts.remove(0).to_ascii_lowercase();
    Some((key, parts))
}

fn parse_ssh_config_recursive(
    path: &Path,
    home: &Path,
    ssh_dir: &Path,
    depth: usize,
    out: &mut Vec<RawSshBlock>,
) {
    if depth > 8 {
        return;
    }
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    let mut current: Option<RawSshBlock> = None;

    for line in text.lines() {
        let Some((key, args)) = split_ssh_directive(line) else {
            continue;
        };
        match key.as_str() {
            "include" => {
                if let Some(blk) = current.take() {
                    out.push(blk);
                }
                for pat in args {
                    let p = expand_tilde(&pat, home);
                    let resolved = if p.is_absolute() { p } else { ssh_dir.join(p) };
                    let name = resolved
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let files = if name.contains('*') || name.contains('?') {
                        let parent = resolved.parent().unwrap_or(ssh_dir);
                        let mut files: Vec<PathBuf> = fs::read_dir(parent)
                            .into_iter()
                            .flatten()
                            .flatten()
                            .filter(|e| mac_config::wild(&name, &e.file_name().to_string_lossy()))
                            .map(|e| e.path())
                            .collect();
                        files.sort();
                        files
                    } else {
                        vec![resolved]
                    };
                    for resolved in files {
                        if resolved.is_file() {
                            parse_ssh_config_recursive(&resolved, home, ssh_dir, depth + 1, out);
                        }
                    }
                }
            }
            "host" => {
                if let Some(blk) = current.take() {
                    out.push(blk);
                }
                let concrete: Vec<String> = args
                    .into_iter()
                    .filter(|a| !a.contains('*') && !a.contains('?') && !a.starts_with('!'))
                    .collect();
                if !concrete.is_empty() {
                    current = Some(RawSshBlock {
                        aliases: concrete,
                        hostname: None,
                    });
                }
            }
            "hostname" => {
                if let Some(ref mut blk) = current {
                    if blk.hostname.is_none() {
                        if let Some(first) = args.into_iter().next() {
                            blk.hostname = Some(first);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(blk) = current {
        out.push(blk);
    }
}

pub fn parse_etc_hosts(text: &str) -> HashMap<String, Ipv4Addr> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let trimmed = strip_ssh_comment(line).trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(ip_str) = parts.next() else {
            continue;
        };
        let Ok(ip) = ip_str.parse::<Ipv4Addr>() else {
            continue;
        };
        if !is_private_ipv4(ip) {
            continue;
        }
        for name in parts {
            map.entry(name.to_ascii_lowercase()).or_insert(ip);
        }
    }
    map
}

pub fn parse_ip_addr_output(text: &str) -> Vec<LocalIface> {
    let mut out = Vec::new();
    for line in text.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.len() < 4 {
            continue;
        }
        let iface = tokens[1].to_string();
        let mut ip_cidr: Option<(Ipv4Addr, u8)> = None;
        let mut brd: Option<Ipv4Addr> = None;
        let mut i = 0;
        while i < tokens.len() {
            if tokens[i] == "inet" && i + 1 < tokens.len() {
                let raw = tokens[i + 1];
                if let Some((ip_s, pref_s)) = raw.split_once('/') {
                    if let (Ok(ip), Ok(pref)) = (ip_s.parse::<Ipv4Addr>(), pref_s.parse::<u8>()) {
                        ip_cidr = Some((ip, pref));
                    }
                }
                i += 2;
                continue;
            }
            if tokens[i] == "brd" && i + 1 < tokens.len() {
                brd = tokens[i + 1].parse::<Ipv4Addr>().ok();
                i += 2;
                continue;
            }
            i += 1;
        }
        if let Some((ip, prefix)) = ip_cidr {
            if !ip.is_loopback() {
                out.push(LocalIface {
                    iface,
                    ip,
                    prefix,
                    broadcast: brd,
                });
            }
        }
    }
    out
}

pub fn parse_ip_neigh_output(text: &str) -> HashMap<Ipv4Addr, (String, String)> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }
        let Ok(ip) = tokens[0].parse::<Ipv4Addr>() else {
            continue;
        };
        if !is_private_ipv4(ip) {
            continue;
        }
        let last = tokens.last().copied().unwrap_or("");
        if last.eq_ignore_ascii_case("FAILED") || last.eq_ignore_ascii_case("INCOMPLETE") {
            continue;
        }
        let mut iface = String::new();
        let mut mac: Option<String> = None;
        let mut i = 1;
        while i < tokens.len() {
            if tokens[i] == "dev" && i + 1 < tokens.len() {
                iface = tokens[i + 1].to_string();
                i += 2;
                continue;
            }
            if tokens[i] == "lladdr" && i + 1 < tokens.len() {
                if let Some(norm) = normalize_mac(tokens[i + 1]) {
                    mac = Some(norm);
                }
                i += 2;
                continue;
            }
            i += 1;
        }
        if let Some(m) = mac {
            out.insert(ip, (m, iface));
        }
    }
    out
}

pub fn normalize_mac(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    if parts.len() != 6 {
        return None;
    }
    let mut bytes = [0u8; 6];
    for (idx, p) in parts.iter().enumerate() {
        if p.len() != 2 {
            return None;
        }
        bytes[idx] = u8::from_str_radix(p, 16).ok()?;
    }
    if bytes == [0; 6] || bytes == [0xff; 6] {
        return None;
    }
    Some(format!(
        "{:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]
    ))
}

pub fn build_magic_packet(mac: &str) -> Option<[u8; 102]> {
    let norm = normalize_mac(mac)?;
    let mut mac_bytes = [0u8; 6];
    for (i, part) in norm.split(':').enumerate() {
        mac_bytes[i] = u8::from_str_radix(part, 16).ok()?;
    }
    let mut pkt = [0u8; 102];
    pkt[..6].fill(0xff);
    for i in 0..16 {
        let start = 6 + i * 6;
        pkt[start..start + 6].copy_from_slice(&mac_bytes);
    }
    Some(pkt)
}

pub fn broadcast_for_ip(ip: Ipv4Addr, ifaces: &[LocalIface]) -> Ipv4Addr {
    for iface in ifaces {
        let mask = if iface.prefix == 0 {
            0u32
        } else if iface.prefix >= 32 {
            u32::MAX
        } else {
            !0u32 << (32 - iface.prefix)
        };
        if (u32::from(ip) & mask) == (u32::from(iface.ip) & mask) {
            if let Some(brd) = iface.broadcast {
                return brd;
            }
            return Ipv4Addr::from((u32::from(ip) & mask) | !mask);
        }
    }
    let o = ip.octets();
    Ipv4Addr::new(o[0], o[1], o[2], 255)
}

fn choose_display_name(aliases: &[String]) -> String {
    let clean: Vec<&String> = aliases
        .iter()
        .filter(|a| a.parse::<Ipv4Addr>().is_err() && !a.to_ascii_lowercase().ends_with(".local"))
        .collect();
    if let Some(cap) = clean
        .iter()
        .find(|a| a.chars().any(|c| c.is_ascii_uppercase()))
    {
        return (*cap).clone();
    }
    if let Some(first) = clean.first() {
        return (*first).clone();
    }
    aliases.first().cloned().unwrap_or_default()
}

fn read_local_hostname() -> String {
    fs::read_to_string("/etc/hostname")
        .or_else(|_| fs::read_to_string("/proc/sys/kernel/hostname"))
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn default_state_path() -> PathBuf {
    let home = env::var("HOME").map(PathBuf::from).unwrap_or_default();
    let state_home = env::var("XDG_STATE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state"));
    state_home.join("ammonite/wake-hosts.json")
}

fn load_persisted(path: &Path) -> PersistedState {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_persisted(path: &Path, state: &PersistedState) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(json) = serde_json::to_string_pretty(state) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, json).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn query_live_ifaces() -> Vec<LocalIface> {
    let Ok(out) = Command::new("ip")
        .args(["-4", "-o", "addr", "show"])
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    parse_ip_addr_output(&String::from_utf8_lossy(&out.stdout))
}

fn query_live_neighbors() -> HashMap<Ipv4Addr, (String, String)> {
    let Ok(out) = Command::new("ip").args(["-4", "neigh", "show"]).output() else {
        return HashMap::new();
    };
    if !out.status.success() {
        return HashMap::new();
    }
    parse_ip_neigh_output(&String::from_utf8_lossy(&out.stdout))
}

pub fn discover_wake_hosts_with(
    ssh_config_path: &Path,
    home: &Path,
    etc_hosts_text: &str,
    local_hostname: &str,
    ifaces: &[LocalIface],
    neighbors: &HashMap<Ipv4Addr, (String, String)>,
    state_path: &Path,
) -> Vec<WakeHost> {
    let ssh_dir = ssh_config_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".ssh"));
    let mut blocks = Vec::new();
    parse_ssh_config_recursive(ssh_config_path, home, &ssh_dir, 0, &mut blocks);

    let etc_hosts = parse_etc_hosts(etc_hosts_text);
    let own_ips: HashSet<Ipv4Addr> = ifaces.iter().map(|i| i.ip).collect();
    let own_host_lc = local_hostname.trim().to_ascii_lowercase();
    let own_host_local = if own_host_lc.is_empty() {
        String::new()
    } else {
        format!("{own_host_lc}.local")
    };

    let mut persisted = load_persisted(state_path);
    let mut dirty = false;
    let mut seen_ids = HashSet::new();
    let mut hosts = Vec::new();

    for blk in blocks {
        if blk.aliases.is_empty() {
            continue;
        }
        // Resolve private IPv4:
        // 1. HostName if private IPv4
        // 2. Any Host alias that is a private IPv4
        // 3. HostName or any Host alias in /etc/hosts
        let mut resolved_ip: Option<Ipv4Addr> = None;
        if let Some(ref hn) = blk.hostname {
            if let Ok(ip) = hn.parse::<Ipv4Addr>() {
                if is_private_ipv4(ip) {
                    resolved_ip = Some(ip);
                }
            }
        }
        if resolved_ip.is_none() {
            for alias in &blk.aliases {
                if let Ok(ip) = alias.parse::<Ipv4Addr>() {
                    if is_private_ipv4(ip) {
                        resolved_ip = Some(ip);
                        break;
                    }
                }
            }
        }
        if resolved_ip.is_none() {
            if let Some(ref hn) = blk.hostname {
                if let Some(&ip) = etc_hosts.get(&hn.to_ascii_lowercase()) {
                    resolved_ip = Some(ip);
                }
            }
        }
        if resolved_ip.is_none() {
            for alias in &blk.aliases {
                if let Some(&ip) = etc_hosts.get(&alias.to_ascii_lowercase()) {
                    resolved_ip = Some(ip);
                    break;
                }
            }
        }

        let has_dot_local = blk
            .hostname
            .as_deref()
            .map(|h| h.to_ascii_lowercase().ends_with(".local"))
            .unwrap_or(false)
            || blk
                .aliases
                .iter()
                .any(|a| a.to_ascii_lowercase().ends_with(".local"));

        if resolved_ip.is_none() && !has_dot_local {
            continue;
        }

        // Skip current machine
        if let Some(ip) = resolved_ip {
            if own_ips.contains(&ip) {
                continue;
            }
        }
        if !own_host_lc.is_empty()
            && blk.aliases.iter().any(|a| {
                let lc = a.to_ascii_lowercase();
                lc == own_host_lc || lc == own_host_local
            })
        {
            continue;
        }

        let id = blk.aliases[0].to_ascii_lowercase();
        if !seen_ids.insert(id.clone()) {
            continue;
        }
        let name = choose_display_name(&blk.aliases);
        let ip_str = resolved_ip.map(|ip| ip.to_string());

        let config_blocks = mac_config::read_blocks(ssh_config_path, home);
        let matching: Vec<&mac_config::ConfigBlock> = config_blocks
            .iter()
            .filter(|b| b.aliases == blk.aliases)
            .collect();
        let configured = matching.iter().find_map(|b| b.mac.clone());

        let mut names = vec![id.clone()];
        names.extend(blk.aliases.iter().map(|a| a.to_ascii_lowercase()));
        if let Some(h) = &blk.hostname {
            names.push(h.clone());
        }
        if let Some(ip) = &ip_str {
            names.push(ip.clone());
        }
        let legacy = mac_config::legacy_mac(state_path, &names);
        let live = resolved_ip.and_then(|ip| neighbors.get(&ip));

        let mut broadcast: Option<String> =
            resolved_ip.map(|ip| broadcast_for_ip(ip, ifaces).to_string());
        if broadcast.is_none() {
            broadcast = legacy.as_ref().and_then(|l| l.1.clone());
        }

        let mac = configured
            .clone()
            .or_else(|| legacy.as_ref().map(|l| l.0.clone()))
            .or_else(|| live.map(|l| l.0.clone()));
        let mut warning = None;
        if let (Some(stored), Some((live_mac, _))) = (&mac, live) {
            if stored != live_mac {
                let msg = format!(
                    "Hardware changed for {}: stored MAC {}, current MAC {}. Using the stored MAC; update it in SSH Keys if the change is expected.",
                    name, stored, live_mac
                );
                eprintln!("ammonite-menubar: {msg}");
                warning = Some(msg);
            }
        }

        if let Some(m) = mac.clone() {
            if configured.is_none() {
                if let Some(b) = matching.first() {
                    if let Err(e) = mac_config::write_mac(ssh_config_path, home, b, &m, None) {
                        eprintln!("ammonite-menubar: {e}");
                        warning.get_or_insert(e);
                    }
                }
            }
            // Keep the legacy cache consistent; never replace a recorded MAC
            // with a different live MAC without approval.
            if warning.is_none() {
                let live_iface = live.map(|l| l.1.clone()).unwrap_or_default();
                let entry = PersistedEntry {
                    mac: m.clone(),
                    ip: ip_str
                        .clone()
                        .or_else(|| persisted.by_id.get(&id).and_then(|e| e.ip.clone())),
                    broadcast: broadcast.clone(),
                    iface: if live_iface.is_empty() {
                        persisted.by_id.get(&id).and_then(|e| e.iface.clone())
                    } else {
                        Some(live_iface)
                    },
                };
                if persisted.by_id.get(&id) != Some(&entry) {
                    persisted.by_id.insert(id.clone(), entry.clone());
                    dirty = true;
                }
                if let Some(ip) = &ip_str {
                    if persisted.by_ip.get(ip) != Some(&entry) {
                        persisted.by_ip.insert(ip.clone(), entry);
                        dirty = true;
                    }
                }
            }
        }

        hosts.push(WakeHost {
            id,
            name,
            ip: ip_str,
            mac,
            broadcast,
            aliases: blk.aliases,
            warning,
        });
    }

    if dirty {
        save_persisted(state_path, &persisted);
    }

    hosts
}

pub fn get_wake_hosts() -> Vec<WakeHost> {
    let home = env::var("HOME").map(PathBuf::from).unwrap_or_default();
    let ssh_config = home.join(".ssh/config");
    let etc_hosts = fs::read_to_string("/etc/hosts").unwrap_or_default();
    let local_hostname = read_local_hostname();
    let ifaces = query_live_ifaces();
    let neighbors = query_live_neighbors();
    let state_path = default_state_path();
    discover_wake_hosts_with(
        &ssh_config,
        &home,
        &etc_hosts,
        &local_hostname,
        &ifaces,
        &neighbors,
        &state_path,
    )
}

pub fn refresh_wake_cache() {
    let _ = get_wake_hosts();
}

pub fn send_magic_packets_sync(
    mac: &str,
    broadcast: &str,
    packets: u8,
    spacing: Duration,
    dry_run: bool,
) -> Result<(), String> {
    let pkt = build_magic_packet(mac).ok_or_else(|| format!("Invalid MAC address: {mac}"))?;
    let target_ip: Ipv4Addr = broadcast
        .parse()
        .unwrap_or(Ipv4Addr::new(255, 255, 255, 255));
    if dry_run {
        return Ok(());
    }
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("UDP bind failed: {e}"))?;
    sock.set_broadcast(true)
        .map_err(|e| format!("SO_BROADCAST failed: {e}"))?;
    let dest = (target_ip, 9u16);
    for i in 0..packets {
        sock.send_to(&pkt, dest)
            .map_err(|e| format!("UDP send_to {target_ip}:9 failed: {e}"))?;
        if i + 1 < packets {
            std::thread::sleep(spacing);
        }
    }
    Ok(())
}

pub async fn wake_host_by_id(host_id: &str) -> WakeResult {
    let dry_run = env::var("AMMONITE_WAKE_DRY_RUN")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let wanted = host_id.trim().to_ascii_lowercase();
    let hosts = tokio::task::spawn_blocking(get_wake_hosts)
        .await
        .unwrap_or_default();
    let Some(host) = hosts.into_iter().find(|h| {
        h.id == wanted
            || h.name.eq_ignore_ascii_case(&wanted)
            || h.aliases.iter().any(|a| a.eq_ignore_ascii_case(&wanted))
    }) else {
        return WakeResult {
            ok: false,
            host: host_id.to_string(),
            mac: None,
            broadcast: None,
            packets: 0,
            dry_run,
            message: format!("Host “{host_id}” not found in ~/.ssh/config"),
        };
    };

    let Some(mac) = host.mac.clone() else {
        return WakeResult {
            ok: false,
            host: host.name.clone(),
            mac: None,
            broadcast: host.broadcast.clone(),
            packets: 0,
            dry_run,
            message: format!(
                "MAC address unknown for {} — reach it once on the LAN while awake so it can be learned",
                host.name
            ),
        };
    };

    let broadcast = host
        .broadcast
        .clone()
        .unwrap_or_else(|| "255.255.255.255".to_string());

    if build_magic_packet(&mac).is_none() {
        return WakeResult {
            ok: false,
            host: host.name.clone(),
            mac: Some(mac.clone()),
            broadcast: Some(broadcast),
            packets: 0,
            dry_run,
            message: format!("Invalid MAC address “{mac}” for {}", host.name),
        };
    }

    let packets = DEFAULT_WAKE_PACKETS;
    if dry_run {
        return WakeResult {
            ok: true,
            host: host.name.clone(),
            mac: Some(mac.clone()),
            broadcast: Some(broadcast.clone()),
            packets,
            dry_run: true,
            message: with_warning(
                format!(
                    "[dry-run] Would send {packets} wake packets to {} ({mac}) via {broadcast}:9",
                    host.name
                ),
                &host.warning,
            ),
        };
    }

    // Send first packet right away or spawn background burst so D-Bus returns immediately
    let mac_bg = mac.clone();
    let brd_bg = broadcast.clone();
    tokio::task::spawn_blocking(move || {
        let _ = send_magic_packets_sync(
            &mac_bg,
            &brd_bg,
            packets,
            Duration::from_millis(DEFAULT_WAKE_SPACING_MS),
            false,
        );
    });

    WakeResult {
        ok: true,
        host: host.name.clone(),
        mac: Some(mac.clone()),
        broadcast: Some(broadcast.clone()),
        packets,
        dry_run: false,
        message: with_warning(
            format!(
                "Sent {packets} wake packets to {} ({mac}) via {broadcast}",
                host.name
            ),
            &host.warning,
        ),
    }
}

fn with_warning(message: String, warning: &Option<String>) -> String {
    match warning {
        Some(w) => format!("{message} Warning: {w}"),
        None => message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = env::temp_dir().join(format!(
            "ammonite-wake-test-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn magic_packet_is_102_bytes() {
        let pkt = build_magic_packet("f8:b1:56:cc:79:14").unwrap();
        assert_eq!(pkt.len(), 102);
        assert_eq!(&pkt[..6], &[0xff; 6]);
        let expected = [0xf8, 0xb1, 0x56, 0xcc, 0x79, 0x14];
        for i in 0..16 {
            assert_eq!(&pkt[6 + i * 6..12 + i * 6], &expected);
        }
        assert!(build_magic_packet("00:00:00:00:00:00").is_none());
        assert!(build_magic_packet("not-a-mac").is_none());
    }

    #[test]
    fn parses_ssh_config_filters_local_and_persists_mac() {
        let dir = temp_dir("ssh");
        let ssh_dir = dir.join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let cfg = ssh_dir.join("config");
        fs::write(
            &cfg,
            r#"
Include ~/.ssh/config.local

Host *
    IdentitiesOnly yes

Host clock Clocky clock.local Clocky.local 10.0.0.186
    HostName fdb1:03a8:35d2:c2a3:5b99:930e:30b1:3112

Host tower Tower5810 tower.local Tower5810.local 10.0.0.113
    HostName fdb1:03a8:35d2:c2a3:5b99:93b8:e1b4:92ad

Host thumper Thumper thumper.local Thumper.local 10.0.0.30
    # HostName fdb1:...
    User user

Host safar Safar safar.local Safar.local 10.0.0.115
    HostName 10.0.0.115

Host earth EarthKingdom
    HostName 10.0.0.60

Host Handy
    HostName fdb1:03a8:35d2:c2a3:5b99:9354:b567:5dcf

Host github.com
    HostName 140.82.114.4
"#,
        )
        .unwrap();

        let etc_hosts = "127.0.0.1 localhost
10.0.0.30 thumper.local thumper
";
        let ifaces = parse_ip_addr_output(
            "2: enp0s25 inet 10.0.0.113/24 brd 10.0.0.255 scope global enp0s25
",
        );
        let neigh = parse_ip_neigh_output(
            "10.0.0.30 dev enp0s25 lladdr f8:b1:56:cc:79:14 STALE
             10.0.0.30 dev docker0 FAILED
             10.0.0.186 dev enp0s25 lladdr b8:27:eb:5e:6c:5a STALE
",
        );
        let state_path = dir.join("state/wake-hosts.json");

        let hosts = discover_wake_hosts_with(
            &cfg,
            &dir,
            etc_hosts,
            "Tower5810",
            &ifaces,
            &neigh,
            &state_path,
        );
        let names: Vec<&str> = hosts.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["Clocky", "Thumper", "Safar", "EarthKingdom"]);
        assert_eq!(hosts[0].mac.as_deref(), Some("b8:27:eb:5e:6c:5a"));
        assert_eq!(hosts[0].broadcast.as_deref(), Some("10.0.0.255"));
        assert_eq!(hosts[1].mac.as_deref(), Some("f8:b1:56:cc:79:14"));
        assert_eq!(hosts[2].mac, None);

        // Now simulate Thumper asleep and gone from ip neigh: persisted MAC survives!
        let empty_neigh = HashMap::new();
        let hosts2 = discover_wake_hosts_with(
            &cfg,
            &dir,
            etc_hosts,
            "Tower5810",
            &ifaces,
            &empty_neigh,
            &state_path,
        );
        assert_eq!(hosts2[1].mac.as_deref(), Some("f8:b1:56:cc:79:14"));
        assert_eq!(hosts2[1].broadcast.as_deref(), Some("10.0.0.255"));

        // Dry-run send validates cleanly without network I/O
        assert!(send_magic_packets_sync(
            "f8:b1:56:cc:79:14",
            "10.0.0.255",
            5,
            Duration::from_millis(1),
            true
        )
        .is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ssh_config_mac_is_learned_migrated_and_not_overwritten() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("config-mac");
        let ssh_dir = dir.join(".ssh");
        fs::create_dir_all(&ssh_dir).unwrap();
        let cfg = ssh_dir.join("config");
        let original = "# personal config\r\nHost *\r\n    IdentitiesOnly yes\r\n\r\nHost thumper thumper.local\r\n    HostName 10.0.0.30\r\n    User user\r\n\r\nHost clock\r\n  HostName 10.0.0.186\r\n\r\nHost fixed\r\n  # ammonite-mac 02:00:00:00:00:03\r\n  HostName 10.0.0.40\r\n";
        fs::write(&cfg, original).unwrap();
        fs::set_permissions(&cfg, fs::Permissions::from_mode(0o600)).unwrap();
        let state = dir.join("wake-hosts.json");
        fs::write(
            &state,
            r#"{"by_id":{"thumper":{"mac":"F8:B1:56:CC:79:14","ip":"10.0.0.30","broadcast":"10.0.0.255"}},"by_ip":{}}"#,
        )
        .unwrap();
        let neigh = parse_ip_neigh_output(
            "10.0.0.186 dev enp0s25 lladdr b8:27:eb:5e:6c:5a REACHABLE\n10.0.0.40 dev enp0s25 lladdr 02:00:00:00:00:99 REACHABLE\n",
        );
        let run = |n: &HashMap<Ipv4Addr, (String, String)>| {
            discover_wake_hosts_with(&cfg, &dir, "", "other", &[], n, &state)
        };
        let hosts = run(&neigh);
        assert_eq!(hosts[0].mac.as_deref(), Some("f8:b1:56:cc:79:14"));
        assert_eq!(hosts[1].mac.as_deref(), Some("b8:27:eb:5e:6c:5a"));
        assert_eq!(hosts[2].mac.as_deref(), Some("02:00:00:00:00:03"));
        assert!(hosts[2]
            .warning
            .as_deref()
            .unwrap()
            .contains("02:00:00:00:00:99"));

        let expected = original
            .replace(
                "Host thumper thumper.local\r\n",
                "Host thumper thumper.local\r\n    # ammonite-mac f8:b1:56:cc:79:14\r\n",
            )
            .replace(
                "Host clock\r\n",
                "Host clock\r\n  # ammonite-mac b8:27:eb:5e:6c:5a\r\n",
            );
        assert_eq!(fs::read_to_string(&cfg).unwrap(), expected);
        assert_eq!(
            fs::metadata(&cfg).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let changed =
            parse_ip_neigh_output("10.0.0.30 dev enp0s25 lladdr 02:00:00:00:00:77 REACHABLE\n");
        let hosts = run(&changed);
        assert_eq!(hosts[0].mac.as_deref(), Some("f8:b1:56:cc:79:14"));
        assert!(hosts[0].warning.is_some());
        assert_eq!(fs::read_to_string(&cfg).unwrap(), expected);

        // SSH config remains authoritative even if the legacy cache is removed.
        fs::remove_file(&state).unwrap();
        let hosts = run(&HashMap::new());
        assert_eq!(hosts[0].mac.as_deref(), Some("f8:b1:56:cc:79:14"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mac_comments_in_included_configs_are_maintained() {
        let dir = temp_dir("config-include");
        let ssh_dir = dir.join(".ssh");
        fs::create_dir_all(ssh_dir.join("conf.d")).unwrap();
        let cfg = ssh_dir.join("config");
        fs::write(&cfg, "Include conf.d/*\n").unwrap();
        let inc = ssh_dir.join("conf.d/lan");
        fs::write(&inc, "Host lan\n  HostName 10.0.0.50").unwrap();
        let neigh = parse_ip_neigh_output("10.0.0.50 dev enp0s25 lladdr 02:00:00:00:00:50 STALE");
        let state = dir.join("state.json");
        let hosts = discover_wake_hosts_with(&cfg, &dir, "", "other", &[], &neigh, &state);
        assert_eq!(hosts[0].mac.as_deref(), Some("02:00:00:00:00:50"));
        assert_eq!(fs::read_to_string(&cfg).unwrap(), "Include conf.d/*\n");
        assert_eq!(
            fs::read_to_string(&inc).unwrap(),
            "Host lan\n  # ammonite-mac 02:00:00:00:00:50\n  HostName 10.0.0.50"
        );
        let b = mac_config::read_blocks(&cfg, &dir).remove(0);
        assert!(mac_config::write_mac(&cfg, &dir, &b, "02:00:00:00:00:51", None).is_err());
        mac_config::write_mac(
            &cfg,
            &dir,
            &b,
            "02:00:00:00:00:51",
            Some("02:00:00:00:00:50"),
        )
        .unwrap();
        assert!(fs::read_to_string(&inc)
            .unwrap()
            .contains("02:00:00:00:00:51"));
        let _ = fs::remove_dir_all(&dir);
    }
}

// Places / Favorites model (XDG user dirs, GTK bookmarks, mounts, recent docs)
// for ammonite-menubar-daemon.
// SPDX-License-Identifier: GPL-3.0-or-later

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

const PATH_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}');

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlaceItem {
    pub name: String,
    pub uri: String,
    pub icon: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MountItem {
    pub name: String,
    pub uri: String,
    pub mount_path: String,
    pub icon: String,
    pub removable: bool,
    pub network: bool,
    pub can_unmount: bool,
    pub can_eject: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecentItem {
    pub name: String,
    pub uri: String,
    pub mime_type: String,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlacesModel {
    pub special: Vec<PlaceItem>,
    pub bookmarks: Vec<PlaceItem>,
    pub mounts: Vec<MountItem>,
    pub network: Vec<PlaceItem>,
    pub recent: Vec<RecentItem>,
}

pub fn path_to_file_uri(path: &Path) -> String {
    let s = path.to_string_lossy();
    let encoded = utf8_percent_encode(&s, PATH_ENCODE_SET).to_string();
    format!("file://{encoded}")
}

pub fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let decoded = percent_decode_str(rest).decode_utf8().ok()?;
    Some(PathBuf::from(decoded.as_ref()))
}

pub fn parse_user_dirs(content: &str, home: &Path) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, val_raw)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let mut val = val_raw.trim().to_string();
        if val.starts_with('"') && val.ends_with('"') && val.len() >= 2 {
            val = val[1..val.len() - 1].to_string();
        }
        let expanded = if let Some(rest) = val.strip_prefix("$HOME/") {
            home.join(rest)
        } else if val == "$HOME" {
            home.to_path_buf()
        } else {
            PathBuf::from(val)
        };
        map.insert(key.to_string(), expanded);
    }
    map
}

pub fn parse_gtk_bookmarks(content: &str) -> Vec<PlaceItem> {
    let mut out = Vec::new();
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let (uri, custom_label) = match line.split_once(' ') {
            Some((u, l)) if !l.trim().is_empty() => (u.trim(), Some(l.trim().to_string())),
            _ => (line, None),
        };
        let is_network = !uri.starts_with("file://");
        let name = custom_label.unwrap_or_else(|| {
            let trimmed = uri.trim_end_matches('/');
            let last = trimmed.rsplit('/').next().unwrap_or(uri);
            percent_decode_str(last)
                .decode_utf8()
                .map(|s| s.to_string())
                .unwrap_or_else(|_| last.to_string())
        });
        let icon = if is_network {
            "folder-remote".to_string()
        } else {
            "folder".to_string()
        };
        out.push(PlaceItem {
            name,
            uri: uri.to_string(),
            icon,
            kind: "bookmark".to_string(),
        });
    }
    out
}

fn unescape_proc_mount(s: &str) -> String {
    s.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

pub fn parse_proc_mounts(content: &str, user: &str, uid: u32) -> Vec<MountItem> {
    let mut out = Vec::new();
    let media_prefix = format!("/media/{user}/");
    let run_media_prefix = format!("/run/media/{user}/");
    let gvfs_prefix = format!("/run/user/{uid}/gvfs/");

    let ignored_fstypes = [
        "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2",
        "pstore", "securityfs", "debugfs", "tracefs", "configfs", "fusectl",
        "hugetlbfs", "mqueue", "autofs", "efivarfs", "binfmt_misc", "squashfs",
        "overlay", "ramfs", "rpc_pipefs", "nsfs", "bpf", "fuse.portal",
        "fuse.gvfsd-fuse",
    ];
    let network_fstypes = ["cifs", "smb3", "nfs", "nfs4", "fuse.sshfs", "davfs", "ncpfs"];

    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let (Some(_dev), Some(mp_raw), Some(fstype)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if ignored_fstypes.contains(&fstype) {
            continue;
        }
        let mp = unescape_proc_mount(mp_raw);
        let is_net = network_fstypes.contains(&fstype) || mp.starts_with(&gvfs_prefix);
        let is_removable = mp.starts_with(&media_prefix) || mp.starts_with(&run_media_prefix);
        let is_mnt = mp.starts_with("/mnt/") && mp.len() > 5;

        if !is_net && !is_removable && !is_mnt {
            continue;
        }

        let name = Path::new(&mp)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| mp.clone());
        let icon = if is_net {
            "folder-remote".to_string()
        } else if is_removable {
            "drive-removable-media".to_string()
        } else {
            "drive-harddisk".to_string()
        };
        out.push(MountItem {
            name,
            uri: path_to_file_uri(Path::new(&mp)),
            mount_path: mp,
            icon,
            removable: is_removable,
            network: is_net,
            can_unmount: true,
            can_eject: is_removable,
        });
    }
    out
}

pub fn parse_recent_xbel(content: &str, max_items: usize, check_exists: bool) -> Vec<RecentItem> {
    let Ok(doc) = roxmltree::Document::parse(content) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for node in doc.descendants().filter(|n| n.has_tag_name("bookmark")) {
        let Some(href) = node.attribute("href") else {
            continue;
        };
        if href.is_empty() {
            continue;
        }
        if check_exists {
            if let Some(p) = file_uri_to_path(href) {
                if !p.exists() {
                    continue;
                }
            }
        }
        let modified = node
            .attribute("modified")
            .or_else(|| node.attribute("visited"))
            .or_else(|| node.attribute("added"))
            .unwrap_or("")
            .to_string();
        let mime_type = node
            .descendants()
            .find(|n| n.has_tag_name("mime-type"))
            .and_then(|n| n.attribute("type"))
            .unwrap_or("application/octet-stream")
            .to_string();
        let trimmed = href.trim_end_matches('/');
        let raw_name = trimmed.rsplit('/').next().unwrap_or(href);
        let name = percent_decode_str(raw_name)
            .decode_utf8()
            .map(|s| s.to_string())
            .unwrap_or_else(|_| raw_name.to_string());
        items.push(RecentItem {
            name,
            uri: href.to_string(),
            mime_type,
            modified,
        });
    }
    items.sort_by(|a, b| b.modified.cmp(&a.modified));
    items.truncate(max_items);
    items
}


struct RecentCache {
    path: PathBuf,
    mtime: Option<SystemTime>,
    len: u64,
    items: Vec<RecentItem>,
}

static RECENT_CACHE: OnceLock<Mutex<Option<RecentCache>>> = OnceLock::new();

/// Parse recently-used.xbel only when its mtime or size changes, with zero per-item
/// stat/GVFS/thumbnail queries so the Recent Documents submenu opens instantaneously.
pub fn load_recent_cached(path: &Path, max_items: usize) -> Vec<RecentItem> {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Vec::new(),
    };
    let mtime = meta.modified().ok();
    let len = meta.len();

    let lock = RECENT_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock() {
        if let Some(c) = guard.as_ref() {
            if c.path == path && c.mtime == mtime && c.len == len {
                return c.items.clone();
            }
        }
    }

    let items = fs::read_to_string(path)
        .map(|c| parse_recent_xbel(&c, max_items, false))
        .unwrap_or_default();
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(RecentCache {
            path: path.to_path_buf(),
            mtime,
            len,
            items: items.clone(),
        });
    }
    items
}


fn normalize_place_uri(uri: &str) -> String {
    let t = uri.trim();
    let trimmed = t.trim_end_matches('/');
    if trimmed.is_empty() || trimmed.ends_with(':') {
        t.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Drop GTK bookmarks that point at a place already listed in the special
/// section (Home, Desktop, Documents, Downloads, Music, Pictures, Videos,
/// Trash), comparing URIs with trailing slashes ignored.
pub fn dedupe_bookmarks_against_special(
    special: &[PlaceItem],
    bookmarks: Vec<PlaceItem>,
) -> Vec<PlaceItem> {
    let seen: std::collections::HashSet<String> =
        special.iter().map(|p| normalize_place_uri(&p.uri)).collect();
    let mut out = Vec::new();
    let mut kept: std::collections::HashSet<String> = std::collections::HashSet::new();
    for b in bookmarks {
        let key = normalize_place_uri(&b.uri);
        if seen.contains(&key) || !kept.insert(key) {
            continue;
        }
        out.push(b);
    }
    out
}

pub fn build_places_model() -> PlacesModel {
    let home = env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/"));
    let config_home = env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let data_home = env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));

    let user_dirs_map = fs::read_to_string(config_home.join("user-dirs.dirs"))
        .map(|c| parse_user_dirs(&c, &home))
        .unwrap_or_default();

    let mut special = vec![PlaceItem {
        name: "Home".to_string(),
        uri: path_to_file_uri(&home),
        icon: "user-home".to_string(),
        kind: "home".to_string(),
    }];

    let xdg_specs = [
        ("XDG_DESKTOP_DIR", "Desktop", "Desktop", "user-desktop"),
        ("XDG_DOCUMENTS_DIR", "Documents", "Documents", "folder-documents"),
        ("XDG_DOWNLOAD_DIR", "Downloads", "Downloads", "folder-download"),
        ("XDG_MUSIC_DIR", "Music", "Music", "folder-music"),
        ("XDG_PICTURES_DIR", "Pictures", "Pictures", "folder-pictures"),
        ("XDG_VIDEOS_DIR", "Videos", "Videos", "folder-videos"),
    ];
    for (key, fallback_dir, label, icon) in xdg_specs {
        let p = user_dirs_map
            .get(key)
            .cloned()
            .unwrap_or_else(|| home.join(fallback_dir));
        if p != home && p.exists() {
            special.push(PlaceItem {
                name: label.to_string(),
                uri: path_to_file_uri(&p),
                icon: icon.to_string(),
                kind: "xdg".to_string(),
            });
        }
    }
    special.push(PlaceItem {
        name: "Trash".to_string(),
        uri: "trash:///".to_string(),
        icon: "user-trash".to_string(),
        kind: "trash".to_string(),
    });

    let bookmarks = fs::read_to_string(config_home.join("gtk-3.0/bookmarks"))
        .map(|c| parse_gtk_bookmarks(&c))
        .unwrap_or_default();
    let bookmarks = dedupe_bookmarks_against_special(&special, bookmarks);

    let user = env::var("USER").unwrap_or_else(|_| "user".to_string());
    let uid = current_uid();
    let mounts = fs::read_to_string("/proc/mounts")
        .map(|c| parse_proc_mounts(&c, &user, uid))
        .unwrap_or_default();

    let network = vec![
        PlaceItem {
            name: "Computer".to_string(),
            uri: "computer:///".to_string(),
            icon: "computer".to_string(),
            kind: "computer".to_string(),
        },
        PlaceItem {
            name: "Network".to_string(),
            uri: "network:///".to_string(),
            icon: "network-workgroup".to_string(),
            kind: "network".to_string(),
        },
    ];

    let recent = load_recent_cached(&data_home.join("recently-used.xbel"), 20);

    PlacesModel {
        special,
        bookmarks,
        mounts,
        network,
        recent,
    }
}

fn current_uid() -> u32 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("Uid:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|u| u.parse::<u32>().ok())
        })
        .unwrap_or(1000)
}

pub fn open_uri(uri: &str) -> bool {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return false;
    }
    let is_folder_or_special = trimmed.starts_with("trash:")
        || trimmed.starts_with("computer:")
        || trimmed.starts_with("network:")
        || trimmed.starts_with("recent:")
        || trimmed.starts_with("smb:")
        || trimmed.starts_with("sftp:")
        || file_uri_to_path(trimmed).map(|p| p.is_dir()).unwrap_or(false);

    if is_folder_or_special {
        if let Ok(mut child) = Command::new("ammonite-shell")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return true;
        }
    }

    if let Ok(mut child) = Command::new("gio")
        .arg("open")
        .arg(trimmed)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        return true;
    }
    false
}

pub fn unmount_mount(target: &str) -> bool {
    Command::new("gio")
        .args(["mount", "-u", target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn eject_mount(target: &str) -> bool {
    Command::new("gio")
        .args(["mount", "-e", target])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn clear_recent() -> bool {
    let home = env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/"));
    let data_home = env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));
    let xbel = data_home.join("recently-used.xbel");
    if let Some(parent) = xbel.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let empty = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<xbel version=\"1.0\" xmlns:bookmark=\"http://www.freedesktop.org/standards/desktop-bookmarks\" xmlns:mime=\"http://www.freedesktop.org/standards/shared-mime-info\"/>\n";
    fs::write(xbel, empty).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_user_dirs() {
        let content = r#"
# comment
XDG_DESKTOP_DIR="$HOME/Desktop"
XDG_DOCUMENTS_DIR="$HOME/Documents"
XDG_DOWNLOAD_DIR="/mnt/data/Downloads"
"#;
        let map = parse_user_dirs(content, Path::new("/home/user"));
        assert_eq!(map["XDG_DESKTOP_DIR"], PathBuf::from("/home/user/Desktop"));
        assert_eq!(map["XDG_DOCUMENTS_DIR"], PathBuf::from("/home/user/Documents"));
        assert_eq!(map["XDG_DOWNLOAD_DIR"], PathBuf::from("/mnt/data/Downloads"));
    }

    #[test]
    fn test_parse_gtk_bookmarks() {
        let content = "file:///home/user/My%20Projects\nfile:///home/user/code Work Code\nsmb://nas/share NAS Share\n";
        let bm = parse_gtk_bookmarks(content);
        assert_eq!(bm.len(), 3);
        assert_eq!(bm[0].name, "My Projects");
        assert_eq!(bm[0].icon, "folder");
        assert_eq!(bm[1].name, "Work Code");
        assert_eq!(bm[2].name, "NAS Share");
        assert_eq!(bm[2].icon, "folder-remote");
    }

    #[test]
    fn test_parse_proc_mounts() {
        let content = r#"
/dev/nvme0n1p2 / ext4 rw,relatime 0 0
tmpfs /run tmpfs rw 0 0
/dev/sdb1 /media/user/USB\040Drive vfat rw 0 0
//nas/media /mnt/media cifs rw 0 0
"#;
        let mounts = parse_proc_mounts(content, "user", 1000);
        assert_eq!(mounts.len(), 2);
        assert_eq!(mounts[0].name, "USB Drive");
        assert!(mounts[0].removable);
        assert!(mounts[0].can_eject);
        assert_eq!(mounts[1].name, "media");
        assert!(mounts[1].network);
    }

    #[test]
    fn test_parse_recent_xbel() {
        let xbel = r#"<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0" xmlns:mime="http://www.freedesktop.org/standards/shared-mime-info">
  <bookmark href="file:///home/user/old.txt" modified="2026-01-01T10:00:00Z">
    <info><metadata owner="http://freedesktop.org"><mime:mime-type type="text/plain"/></metadata></info>
  </bookmark>
  <bookmark href="file:///home/user/My%20Report.pdf" modified="2026-12-18T01:00:00Z">
    <info><metadata owner="http://freedesktop.org"><mime:mime-type type="application/pdf"/></metadata></info>
  </bookmark>
</xbel>"#;
        let recent = parse_recent_xbel(xbel, 10, false);
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].name, "My Report.pdf");
        assert_eq!(recent[0].mime_type, "application/pdf");
        assert_eq!(recent[1].name, "old.txt");
    }

    #[test]
    fn test_dedupe_bookmarks_against_special() {
        let mk = |name: &str, uri: &str| PlaceItem {
            name: name.to_string(),
            uri: uri.to_string(),
            icon: "folder".to_string(),
            kind: "bookmark".to_string(),
        };
        let special = vec![
            mk("Home", "file:///home/user"),
            mk("Desktop", "file:///home/user/Desktop"),
            mk("Documents", "file:///home/user/Documents"),
            mk("Downloads", "file:///home/user/Downloads"),
            mk("Music", "file:///home/user/Music"),
            mk("Pictures", "file:///home/user/Pictures"),
            mk("Videos", "file:///home/user/Videos"),
            mk("Trash", "trash:///"),
        ];
        let bookmarks = vec![
            mk("user@Thumper", "sftp://thumper.local/home/user"),
            mk("Documents", "file:///home/user/Documents/"),
            mk("Icons", "file:///usr/share/icons/Yaru/48x48"),
            mk("Desktop", "file:///home/user/Desktop"),
            mk("Applications", "file:///usr/share/applications"),
            mk("Autostart", "file:///home/user/.config/autostart"),
            mk("Music", "file:///home/user/Music"),
            mk("Pictures", "file:///home/user/Pictures"),
            mk("Videos", "file:///home/user/Videos"),
            mk("Downloads", "file:///home/user/Downloads"),
            mk("Icons again", "file:///usr/share/icons/Yaru/48x48/"),
        ];
        let out = dedupe_bookmarks_against_special(&special, bookmarks);
        let names: Vec<&str> = out.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, vec!["user@Thumper", "Icons", "Applications", "Autostart"]);
    }
}

// XDG .desktop Applications scanner and launcher for ammonite-menubar-daemon.
// SPDX-License-Identifier: GPL-3.0-or-later

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopAction {
    pub id: String,
    pub name: String,
    pub icon: String,
    #[serde(skip_serializing)]
    pub exec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppEntry {
    pub desktop_id: String,
    pub name: String,
    pub generic_name: String,
    pub comment: String,
    pub icon: String,
    pub category: String,
    pub terminal: bool,
    pub actions: Vec<DesktopAction>,
    #[serde(skip_serializing)]
    pub path: PathBuf,
    #[serde(skip_serializing)]
    pub exec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CategoryGroup {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub apps: Vec<AppEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplicationsTree {
    pub locale: String,
    pub categories: Vec<CategoryGroup>,
    pub total_apps: usize,
}

struct CategoryDef {
    id: &'static str,
    name: &'static str,
    icon: &'static str,
    xdg_keys: &'static [&'static str],
}

const CATEGORIES: &[CategoryDef] = &[
    CategoryDef {
        id: "accessories",
        name: "Accessories",
        icon: "applications-accessories",
        xdg_keys: &["Utility"],
    },
    CategoryDef {
        id: "education",
        name: "Education",
        icon: "applications-science",
        xdg_keys: &["Education", "Science"],
    },
    CategoryDef {
        id: "games",
        name: "Games",
        icon: "applications-games",
        xdg_keys: &["Game"],
    },
    CategoryDef {
        id: "graphics",
        name: "Graphics",
        icon: "applications-graphics",
        xdg_keys: &["Graphics"],
    },
    CategoryDef {
        id: "internet",
        name: "Internet",
        icon: "applications-internet",
        xdg_keys: &["Network"],
    },
    CategoryDef {
        id: "office",
        name: "Office",
        icon: "applications-office",
        xdg_keys: &["Office"],
    },
    CategoryDef {
        id: "programming",
        name: "Programming",
        icon: "applications-development",
        xdg_keys: &["Development"],
    },
    CategoryDef {
        id: "sound-video",
        name: "Sound & Video",
        icon: "applications-multimedia",
        xdg_keys: &["AudioVideo", "Audio", "Video"],
    },
    CategoryDef {
        id: "system-tools",
        name: "System Tools",
        icon: "applications-system",
        xdg_keys: &["System"],
    },
    CategoryDef {
        id: "preferences",
        name: "Preferences",
        icon: "preferences-system",
        xdg_keys: &["Settings"],
    },
    CategoryDef {
        id: "universal-access",
        name: "Universal Access",
        icon: "preferences-desktop-accessibility",
        xdg_keys: &["Accessibility"],
    },
    CategoryDef {
        id: "other",
        name: "Other",
        icon: "applications-other",
        xdg_keys: &[],
    },
];

pub fn locale_candidates(locale: &str) -> Vec<String> {
    let trimmed = locale.trim();
    if trimmed.is_empty() || trimmed == "C" || trimmed == "POSIX" {
        return Vec::new();
    }
    let (base_with_enc, modifier) = match trimmed.split_once('@') {
        Some((b, m)) => (b, Some(m)),
        None => (trimmed, None),
    };
    let base = match base_with_enc.split_once('.') {
        Some((b, _)) => b,
        None => base_with_enc,
    };
    let (lang, country) = match base.split_once('_') {
        Some((l, c)) => (l, Some(c)),
        None => (base, None),
    };

    let mut out = Vec::new();
    if let (Some(c), Some(m)) = (country, modifier) {
        out.push(format!("{lang}_{c}@{m}"));
    }
    if let Some(c) = country {
        out.push(format!("{lang}_{c}"));
    }
    if let Some(m) = modifier {
        out.push(format!("{lang}@{m}"));
    }
    if !lang.is_empty() {
        out.push(lang.to_string());
    }
    out
}

fn lookup_localized(
    section: &HashMap<String, String>,
    key: &str,
    candidates: &[String],
) -> String {
    for loc in candidates {
        let lkey = format!("{key}[{loc}]");
        if let Some(val) = section.get(&lkey) {
            if !val.trim().is_empty() {
                return unescape_desktop_string(val);
            }
        }
    }
    section
        .get(key)
        .map(|v| unescape_desktop_string(v))
        .unwrap_or_default()
}

fn unescape_desktop_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('s') => out.push(' '),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_ini(content: &str) -> HashMap<String, HashMap<String, String>> {
    let mut sections: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut current = String::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            current = line[1..line.len() - 1].trim().to_string();
            sections.entry(current.clone()).or_default();
            continue;
        }
        if current.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            sections
                .entry(current.clone())
                .or_default()
                .entry(k.trim().to_string())
                .or_insert_with(|| v.trim().to_string());
        }
    }
    sections
}

fn split_semicolon(val: &str) -> Vec<String> {
    val.split(';')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

fn executable_exists(cmd: &str) -> bool {
    let p = Path::new(cmd);
    if p.is_absolute() {
        return p.is_file();
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            if dir.join(cmd).is_file() {
                return true;
            }
        }
    }
    false
}

pub fn current_desktops() -> Vec<String> {
    match env::var("XDG_CURRENT_DESKTOP") {
        Ok(val) if !val.trim().is_empty() => val
            .split(':')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        _ => vec!["GNOME".to_string(), "ubuntu".to_string()],
    }
}

pub fn xdg_application_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let data_home = env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var("HOME").ok().map(|h| PathBuf::from(h).join(".local/share")));
    if let Some(dh) = data_home {
        dirs.push(dh.join("applications"));
    }

    let data_dirs = env::var("XDG_DATA_DIRS")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_string());
    for entry in data_dirs.split(':') {
        let e = entry.trim();
        if !e.is_empty() {
            let p = PathBuf::from(e).join("applications");
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
    }
    dirs
}

fn pick_category(cats: &[String]) -> &'static str {
    let priority_order = [
        "programming",
        "graphics",
        "sound-video",
        "internet",
        "office",
        "games",
        "education",
        "universal-access",
        "preferences",
        "system-tools",
        "accessories",
    ];
    for id in priority_order {
        if let Some(def) = CATEGORIES.iter().find(|c| c.id == id) {
            if cats.iter().any(|c| def.xdg_keys.iter().any(|k| k.eq_ignore_ascii_case(c))) {
                return def.id;
            }
        }
    }
    "other"
}

pub fn parse_desktop_file(
    desktop_id: &str,
    path: &Path,
    content: &str,
    candidates: &[String],
    desktops: &[String],
) -> Option<AppEntry> {
    let sections = parse_ini(content);
    let entry = sections.get("Desktop Entry")?;

    if entry.get("Type").map(|s| s.as_str()) != Some("Application") {
        return None;
    }
    if entry.get("NoDisplay").map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(false) {
        return None;
    }
    if entry.get("Hidden").map(|s| s.eq_ignore_ascii_case("true")).unwrap_or(false) {
        return None;
    }
    if let Some(only) = entry.get("OnlyShowIn") {
        let allowed = split_semicolon(only);
        if !allowed.is_empty()
            && !allowed
                .iter()
                .any(|a| desktops.iter().any(|d| d.eq_ignore_ascii_case(a)))
        {
            return None;
        }
    }
    if let Some(not_in) = entry.get("NotShowIn") {
        let blocked = split_semicolon(not_in);
        if blocked
            .iter()
            .any(|b| desktops.iter().any(|d| d.eq_ignore_ascii_case(b)))
        {
            return None;
        }
    }
    if let Some(try_exec) = entry.get("TryExec") {
        if !try_exec.is_empty() && !executable_exists(try_exec) {
            return None;
        }
    }

    let name = lookup_localized(entry, "Name", candidates);
    if name.is_empty() {
        return None;
    }
    let exec = entry.get("Exec").cloned().unwrap_or_default();
    if exec.is_empty() {
        return None;
    }

    let generic_name = lookup_localized(entry, "GenericName", candidates);
    let comment = lookup_localized(entry, "Comment", candidates);
    let icon = entry
        .get("Icon")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "application-x-executable".to_string());
    let terminal = entry
        .get("Terminal")
        .map(|s| s.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let cats = entry
        .get("Categories")
        .map(|c| split_semicolon(c))
        .unwrap_or_default();
    let category = pick_category(&cats).to_string();

    let mut actions = Vec::new();
    if let Some(act_list) = entry.get("Actions") {
        for act_id in split_semicolon(act_list) {
            let sec_name = format!("Desktop Action {act_id}");
            if let Some(act_sec) = sections.get(&sec_name) {
                let act_name = lookup_localized(act_sec, "Name", candidates);
                let act_exec = act_sec.get("Exec").cloned().unwrap_or_default();
                if !act_name.is_empty() && !act_exec.is_empty() {
                    let act_icon = act_sec.get("Icon").cloned().unwrap_or_default();
                    actions.push(DesktopAction {
                        id: act_id,
                        name: act_name,
                        icon: act_icon,
                        exec: act_exec,
                    });
                }
            }
        }
    }

    Some(AppEntry {
        desktop_id: desktop_id.to_string(),
        name,
        generic_name,
        comment,
        icon,
        category,
        terminal,
        actions,
        path: path.to_path_buf(),
        exec,
    })
}

fn collect_desktop_files_in_dir(
    root: &Path,
    dir: &Path,
    prefix: &str,
    out: &mut Vec<(String, PathBuf)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for ent in entries.flatten() {
        let path = ent.path();
        let file_name = ent.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            let next_prefix = if prefix.is_empty() {
                file_name
            } else {
                format!("{prefix}-{file_name}")
            };
            collect_desktop_files_in_dir(root, &path, &next_prefix, out);
        } else if file_name.ends_with(".desktop") {
            let desktop_id = if prefix.is_empty() {
                file_name
            } else {
                format!("{prefix}-{file_name}")
            };
            out.push((desktop_id, path));
        }
    }
}

pub fn scan_applications_in_dirs(
    dirs: &[PathBuf],
    locale: &str,
    desktops: &[String],
) -> ApplicationsTree {
    let candidates = locale_candidates(locale);
    let mut seen: HashSet<String> = HashSet::new();
    let mut by_cat: BTreeMap<String, Vec<AppEntry>> = BTreeMap::new();

    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        let mut found = Vec::new();
        collect_desktop_files_in_dir(dir, dir, "", &mut found);
        found.sort_by(|a, b| a.0.cmp(&b.0));

        for (desktop_id, path) in found {
            if !seen.insert(desktop_id.clone()) {
                continue;
            }
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            if let Some(app) =
                parse_desktop_file(&desktop_id, &path, &content, &candidates, desktops)
            {
                by_cat.entry(app.category.clone()).or_default().push(app);
            }
        }
    }

    let mut categories = Vec::new();
    let mut total_apps = 0usize;
    for def in CATEGORIES {
        if let Some(mut apps) = by_cat.remove(def.id) {
            apps.sort_by(|a, b| {
                a.name
                    .to_lowercase()
                    .cmp(&b.name.to_lowercase())
                    .then_with(|| a.desktop_id.cmp(&b.desktop_id))
            });
            total_apps += apps.len();
            categories.push(CategoryGroup {
                id: def.id.to_string(),
                name: def.name.to_string(),
                icon: def.icon.to_string(),
                apps,
            });
        }
    }

    ApplicationsTree {
        locale: locale.to_string(),
        categories,
        total_apps,
    }
}

pub fn scan_applications(locale: &str) -> ApplicationsTree {
    let effective_locale = if locale.trim().is_empty() {
        env::var("LC_MESSAGES")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| env::var("LANG").ok())
            .unwrap_or_else(|| "en_US.UTF-8".to_string())
    } else {
        locale.to_string()
    };
    let dirs = xdg_application_dirs();
    let desktops = current_desktops();
    scan_applications_in_dirs(&dirs, &effective_locale, &desktops)
}

pub fn parse_exec_line(exec: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut quote_char = '"';
    let mut chars = exec.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '\\' && quote_char == '"' {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            } else if c == quote_char {
                in_quotes = false;
            } else {
                cur.push(c);
            }
        } else if c == '"' || c == '\'' {
            in_quotes = true;
            quote_char = c;
        } else if c.is_whitespace() {
            if !cur.is_empty() {
                args.push(std::mem::take(&mut cur));
            }
        } else if c == '\\' {
            if let Some(next) = chars.next() {
                cur.push(next);
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }

    args.into_iter()
        .filter_map(|tok| {
            if tok.len() == 2 && tok.starts_with('%') {
                let code = tok.as_bytes()[1] as char;
                if matches!(
                    code,
                    'f' | 'F' | 'u' | 'U' | 'd' | 'D' | 'n' | 'N' | 'i' | 'c' | 'k' | 'v' | 'm'
                ) {
                    return None;
                }
                if code == '%' {
                    return Some("%".to_string());
                }
            }
            Some(tok.replace("%%", "%"))
        })
        .collect()
}

pub fn launch_app(desktop_id: &str, action_id: &str) -> bool {
    let dirs = xdg_application_dirs();
    let desktops = current_desktops();
    let candidates = locale_candidates(&env::var("LANG").unwrap_or_default());

    for dir in &dirs {
        let mut found = Vec::new();
        collect_desktop_files_in_dir(dir, dir, "", &mut found);
        for (id, path) in found {
            if id != desktop_id {
                continue;
            }
            if action_id.is_empty() {
                if let Ok(mut child) = Command::new("gio")
                    .arg("launch")
                    .arg(&path)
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
            let Ok(content) = fs::read_to_string(&path) else {
                return false;
            };
            let Some(app) = parse_desktop_file(&id, &path, &content, &candidates, &desktops) else {
                return false;
            };
            let exec_str = if action_id.is_empty() {
                app.exec.clone()
            } else if let Some(act) = app.actions.iter().find(|a| a.id == action_id) {
                act.exec.clone()
            } else {
                return false;
            };
            let argv = parse_exec_line(&exec_str);
            if argv.is_empty() {
                return false;
            }
            let spawn_res = if app.terminal {
                Command::new("x-terminal-emulator")
                    .arg("-e")
                    .args(&argv)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
            } else {
                Command::new(&argv[0])
                    .args(&argv[1..])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
            };
            if let Ok(mut child) = spawn_res {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return true;
            }
            return false;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_locale_candidates() {
        assert_eq!(locale_candidates("chr_US.UTF-8"), vec!["chr_US", "chr"]);
        assert_eq!(locale_candidates("fr_CA.UTF-8"), vec!["fr_CA", "fr"]);
        assert_eq!(locale_candidates("de"), vec!["de"]);
        assert_eq!(
            locale_candidates("sr_RS.UTF-8@latin"),
            vec!["sr_RS@latin", "sr_RS", "sr@latin", "sr"]
        );
        assert!(locale_candidates("C").is_empty());
    }

    #[test]
    fn test_parse_desktop_localization_and_actions() {
        let content = r#"
[Desktop Entry]
Type=Application
Name=Ammonite Files
Name[chr_US]=ᎠᎼᎾᎢᏘ
Name[fr_CA]=Fichiers Ammonite
Comment=Browse files
Comment[chr]=ᏗᎪᏪᎵ ᏗᎧᏃᏗ
Icon=com.webaugur.Ammonite
Exec=ammonite-shell %U
Categories=System;Utility;
Actions=new-window;

[Desktop Action new-window]
Name=New Window
Name[chr_US]=ᎢᏤ Der
Exec=ammonite-shell --new-window
"#;
        let desktops = vec!["GNOME".to_string()];
        let chr = parse_desktop_file(
            "ammonite.desktop",
            Path::new("/usr/share/applications/ammonite.desktop"),
            content,
            &locale_candidates("chr_US.UTF-8"),
            &desktops,
        )
        .unwrap();
        assert_eq!(chr.name, "ᎠᎼᎾᎢᏘ");
        assert_eq!(chr.comment, "ᏗᎪᏪᎵ ᏗᎧᏃᏗ");
        assert_eq!(chr.category, "system-tools");
        assert_eq!(chr.actions.len(), 1);
        assert_eq!(chr.actions[0].id, "new-window");
        assert_eq!(chr.actions[0].name, "ᎢᏤ Der");

        let fr = parse_desktop_file(
            "ammonite.desktop",
            Path::new("/usr/share/applications/ammonite.desktop"),
            content,
            &locale_candidates("fr_CA.UTF-8"),
            &desktops,
        )
        .unwrap();
        assert_eq!(fr.name, "Fichiers Ammonite");
        assert_eq!(fr.comment, "Browse files");
    }

    #[test]
    fn test_filtering_nodisplay_hidden_onlyshowin_notshowin() {
        let desktops = vec!["GNOME".to_string()];
        let cands = locale_candidates("en_US.UTF-8");

        let nodisp = "[Desktop Entry]\nType=Application\nName=A\nExec=true\nNoDisplay=true\n";
        assert!(parse_desktop_file("a.desktop", Path::new("a"), nodisp, &cands, &desktops).is_none());

        let hidden = "[Desktop Entry]\nType=Application\nName=B\nExec=true\nHidden=true\n";
        assert!(parse_desktop_file("b.desktop", Path::new("b"), hidden, &cands, &desktops).is_none());

        let kde_only = "[Desktop Entry]\nType=Application\nName=C\nExec=true\nOnlyShowIn=KDE;\n";
        assert!(parse_desktop_file("c.desktop", Path::new("c"), kde_only, &cands, &desktops).is_none());

        let not_gnome = "[Desktop Entry]\nType=Application\nName=D\nExec=true\nNotShowIn=GNOME;\n";
        assert!(parse_desktop_file("d.desktop", Path::new("d"), not_gnome, &cands, &desktops).is_none());
    }

    #[test]
    fn test_override_precedence_in_scan() {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let base = env::temp_dir().join(format!("ammonite-apps-test-{nanos}"));
        let hi = base.join("hi");
        let lo = base.join("lo");
        fs::create_dir_all(&hi).unwrap();
        fs::create_dir_all(&lo).unwrap();

        fs::write(
            lo.join("foo.desktop"),
            "[Desktop Entry]\nType=Application\nName=Low Foo\nExec=true\nCategories=Network;\n",
        )
        .unwrap();
        fs::write(
            hi.join("foo.desktop"),
            "[Desktop Entry]\nType=Application\nName=High Foo\nExec=true\nCategories=Office;\n",
        )
        .unwrap();
        fs::write(
            lo.join("bar.desktop"),
            "[Desktop Entry]\nType=Application\nName=Bar\nExec=true\nCategories=Game;\n",
        )
        .unwrap();
        fs::write(
            hi.join("bar.desktop"),
            "[Desktop Entry]\nType=Application\nName=Bar\nExec=true\nNoDisplay=true\n",
        )
        .unwrap();

        let tree = scan_applications_in_dirs(&[hi, lo], "en_US.UTF-8", &["GNOME".to_string()]);
        assert_eq!(tree.total_apps, 1);
        assert_eq!(tree.categories.len(), 1);
        assert_eq!(tree.categories[0].id, "office");
        assert_eq!(tree.categories[0].apps[0].name, "High Foo");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_parse_exec_line() {
        assert_eq!(
            parse_exec_line("ammonite-shell --new-window %U"),
            vec!["ammonite-shell", "--new-window"]
        );
        assert_eq!(
            parse_exec_line("\"/usr/bin/my app\" --flag %f"),
            vec!["/usr/bin/my app", "--flag"]
        );
    }
}

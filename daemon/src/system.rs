// System status & control backend for Ammonite Top Menubar:
// - Bluetooth (org.bluez + org.bluez.Battery1 + org.freedesktop.UPower fallback)
// - Network (org.freedesktop.NetworkManager)
// - Power Profiles (org.freedesktop.UPower.PowerProfiles / net.hadess.PowerProfiles)
// - Volume (wpctl / pactl fallback)
// - Display Mode (Light / Dark / Night via gsettings) & Do Not Disturb
// SPDX-License-Identifier: GPL-3.0-or-later

use serde::Serialize;
use std::collections::HashMap;
use std::process::Command;
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};
use zbus::{Connection, Proxy};

// ---------------------------------------------------------------------------
// Bluetooth + Battery (BlueZ Battery1 + UPower native-path / serial fallback)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BluetoothDevice {
    pub path: String,
    pub address: String,
    pub name: String,
    pub icon: String,
    pub paired: bool,
    pub connected: bool,
    pub trusted: bool,
    pub battery_percentage: Option<u8>,
    pub battery_icon: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BluetoothState {
    pub available: bool,
    pub powered: bool,
    pub adapter_path: String,
    pub devices: Vec<BluetoothDevice>,
}

pub fn battery_icon_for_pct(pct: u8) -> &'static str {
    match pct {
        0..=10 => "battery-level-0-symbolic",
        11..=20 => "battery-level-20-symbolic",
        21..=35 => "battery-level-30-symbolic",
        36..=55 => "battery-level-50-symbolic",
        56..=75 => "battery-level-70-symbolic",
        76..=90 => "battery-level-90-symbolic",
        _ => "battery-level-100-symbolic",
    }
}

pub fn sort_bluetooth_devices(devices: &mut [BluetoothDevice]) {
    devices.sort_by(|a, b| {
        b.connected
            .cmp(&a.connected)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.address.cmp(&b.address))
    });
}

#[derive(Debug, Clone)]
pub struct UpowerBatteryEntry {
    pub native_path: String,
    pub serial: String,
    pub percentage: u8,
}

pub fn match_upower_battery(
    device_path: &str,
    address: &str,
    entries: &[UpowerBatteryEntry],
) -> Option<u8> {
    let addr_norm = address.trim().to_ascii_uppercase();
    for e in entries {
        if !e.native_path.is_empty() && e.native_path == device_path {
            return Some(e.percentage);
        }
    }
    if !addr_norm.is_empty() {
        for e in entries {
            if !e.serial.is_empty() && e.serial.trim().to_ascii_uppercase() == addr_norm {
                return Some(e.percentage);
            }
        }
    }
    None
}

async fn query_upower_batteries(conn: &Connection) -> Vec<UpowerBatteryEntry> {
    let mut out = Vec::new();
    let Ok(proxy) = Proxy::new(
        conn,
        "org.freedesktop.UPower",
        "/org/freedesktop/UPower",
        "org.freedesktop.UPower",
    )
    .await
    else {
        return out;
    };
    let Ok(paths) = proxy
        .call::<_, _, Vec<OwnedObjectPath>>("EnumerateDevices", &())
        .await
    else {
        return out;
    };
    for p in paths {
        let Ok(dev) = Proxy::new(
            conn,
            "org.freedesktop.UPower",
            p.as_str(),
            "org.freedesktop.UPower.Device",
        )
        .await
        else {
            continue;
        };
        let native_path = dev
            .get_property::<String>("NativePath")
            .await
            .unwrap_or_default();
        let serial = dev
            .get_property::<String>("Serial")
            .await
            .unwrap_or_default();
        // Only consider devices that look BlueZ-backed or carry a serial/headset path
        let is_bt = native_path.starts_with("/org/bluez/")
            || p.as_str().contains("headset_dev_")
            || p.as_str().contains("headphones_dev_")
            || p.as_str().contains("bluez");
        if !is_bt && serial.is_empty() {
            continue;
        }
        let pct_f = dev.get_property::<f64>("Percentage").await.unwrap_or(-1.0);
        if pct_f >= 0.0 && pct_f <= 100.0 {
            let pct = pct_f.round().clamp(0.0, 100.0) as u8;
            out.push(UpowerBatteryEntry {
                native_path,
                serial,
                percentage: pct,
            });
        }
    }
    out
}

fn val_str(map: &HashMap<String, OwnedValue>, key: &str) -> String {
    map.get(key)
        .and_then(|v| <&str>::try_from(v).ok())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn val_bool(map: &HashMap<String, OwnedValue>, key: &str) -> bool {
    map.get(key)
        .and_then(|v| bool::try_from(v).ok())
        .unwrap_or(false)
}

fn val_u8(map: &HashMap<String, OwnedValue>, key: &str) -> Option<u8> {
    map.get(key).and_then(|v| u8::try_from(v).ok())
}

pub fn has_bluetooth_hardware_in(dir: &std::path::Path) -> bool {
    let Ok(mut entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.any(|e| e.is_ok())
}

pub fn has_bluetooth_hardware() -> bool {
    has_bluetooth_hardware_in(std::path::Path::new("/sys/class/bluetooth"))
}

pub async fn get_bluetooth_state() -> BluetoothState {
    let empty = BluetoothState {
        available: false,
        powered: false,
        adapter_path: String::new(),
        devices: Vec::new(),
    };
    if !has_bluetooth_hardware() {
        return empty;
    }
    let Ok(conn) = Connection::system().await else {
        return empty;
    };
    let Ok(om) = Proxy::new(
        &conn,
        "org.bluez",
        "/",
        "org.freedesktop.DBus.ObjectManager",
    )
    .await
    else {
        return empty;
    };
    type ManagedObjects = HashMap<OwnedObjectPath, HashMap<String, HashMap<String, OwnedValue>>>;
    let Ok(objects) = om.call::<_, _, ManagedObjects>("GetManagedObjects", &()).await else {
        return empty;
    };

    let mut adapter_path = String::new();
    let mut powered = false;
    let mut raw_devices: Vec<(BluetoothDevice, bool)> = Vec::new();

    for (path, ifaces) in &objects {
        if let Some(adapter) = ifaces.get("org.bluez.Adapter1") {
            if adapter_path.is_empty() {
                adapter_path = path.to_string();
                powered = val_bool(adapter, "Powered");
            }
        }
        if let Some(dev) = ifaces.get("org.bluez.Device1") {
            let paired = val_bool(dev, "Paired");
            let connected = val_bool(dev, "Connected");
            if !paired && !connected {
                continue;
            }
            let address = val_str(dev, "Address");
            let alias = val_str(dev, "Alias");
            let name = if !alias.is_empty() {
                alias
            } else {
                let n = val_str(dev, "Name");
                if !n.is_empty() {
                    n
                } else {
                    address.clone()
                }
            };
            let icon = {
                let i = val_str(dev, "Icon");
                if i.is_empty() {
                    "bluetooth-active-symbolic".to_string()
                } else if i.ends_with("-symbolic") {
                    i
                } else {
                    format!("{i}-symbolic")
                }
            };
            let trusted = val_bool(dev, "Trusted");
            let bluez_pct = ifaces
                .get("org.bluez.Battery1")
                .and_then(|b| val_u8(b, "Percentage"));
            let has_bluez_bat = bluez_pct.is_some();
            let battery_icon = bluez_pct.map(|p| battery_icon_for_pct(p).to_string());
            raw_devices.push((
                BluetoothDevice {
                    path: path.to_string(),
                    address,
                    name,
                    icon,
                    paired,
                    connected,
                    trusted,
                    battery_percentage: bluez_pct,
                    battery_icon,
                },
                has_bluez_bat,
            ));
        }
    }

    if adapter_path.is_empty() {
        return empty;
    }

    // Fallback to UPower for any device missing org.bluez.Battery1
    let needs_upower = raw_devices.iter().any(|(_, has)| !has);
    let upower_entries = if needs_upower {
        query_upower_batteries(&conn).await
    } else {
        Vec::new()
    };

    let mut devices: Vec<BluetoothDevice> = raw_devices
        .into_iter()
        .map(|(mut d, has_bluez)| {
            if !has_bluez {
                if let Some(pct) = match_upower_battery(&d.path, &d.address, &upower_entries) {
                    d.battery_percentage = Some(pct);
                    d.battery_icon = Some(battery_icon_for_pct(pct).to_string());
                }
            }
            d
        })
        .collect();

    sort_bluetooth_devices(&mut devices);

    BluetoothState {
        available: true,
        powered,
        adapter_path,
        devices,
    }
}

pub async fn set_bluetooth_powered(powered: bool) -> bool {
    let state = get_bluetooth_state().await;
    if !state.available || state.adapter_path.is_empty() {
        return false;
    }
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Ok(proxy) = Proxy::new(
        &conn,
        "org.bluez",
        state.adapter_path.as_str(),
        "org.bluez.Adapter1",
    )
    .await
    else {
        return false;
    };
    proxy.set_property("Powered", powered).await.is_ok()
}

pub async fn connect_bluetooth_device(device_path: &str, connect: bool) -> bool {
    if !has_bluetooth_hardware() || !device_path.starts_with("/org/bluez/") {
        return false;
    }
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Ok(proxy) = Proxy::new(&conn, "org.bluez", device_path, "org.bluez.Device1").await else {
        return false;
    };
    let method = if connect { "Connect" } else { "Disconnect" };
    proxy.call::<_, _, ()>(method, &()).await.is_ok()
}

// ---------------------------------------------------------------------------
// Network (org.freedesktop.NetworkManager)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NetworkDevice {
    pub path: String,
    pub iface: String,
    pub device_type: String,
    pub state: u32,
    pub state_label: String,
    pub active_connection_id: String,
    pub active_connection_path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct NetworkConnection {
    pub path: String,
    pub uuid: String,
    pub id: String,
    pub conn_type: String,
    pub active: bool,
    pub active_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkState {
    pub available: bool,
    pub networking_enabled: bool,
    pub wireless_enabled: bool,
    pub has_wifi: bool,
    pub primary_type: String,
    pub connected: bool,
    pub devices: Vec<NetworkDevice>,
    pub connections: Vec<NetworkConnection>,
}

pub fn nm_device_type_label(dtype: u32) -> &'static str {
    match dtype {
        1 => "ethernet",
        2 => "wifi",
        5 => "bt",
        13 => "bridge",
        14 => "generic",
        16 => "tun",
        29 => "wireguard",
        _ => "other",
    }
}

pub fn nm_device_state_label(state: u32) -> &'static str {
    match state {
        10 => "Unmanaged",
        20 => "Unavailable",
        30 => "Disconnected",
        40..=90 => "Connecting",
        100 => "Connected",
        110 => "Disconnecting",
        120 => "Failed",
        _ => "Unknown",
    }
}

pub fn is_virtual_noise_iface(iface: &str, dtype: u32) -> bool {
    if iface == "lo"
        || iface.starts_with("docker")
        || iface.starts_with("br-")
        || iface.starts_with("virbr")
        || iface.starts_with("veth")
    {
        return true;
    }
    dtype == 14 && iface == "lo"
}

pub async fn get_network_state() -> NetworkState {
    let empty = NetworkState {
        available: false,
        networking_enabled: false,
        wireless_enabled: false,
        has_wifi: false,
        primary_type: "none".to_string(),
        connected: false,
        devices: Vec::new(),
        connections: Vec::new(),
    };
    let Ok(conn) = Connection::system().await else {
        return empty;
    };
    let Ok(nm) = Proxy::new(
        &conn,
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager",
        "org.freedesktop.NetworkManager",
    )
    .await
    else {
        return empty;
    };

    let Ok(networking_enabled) = nm.get_property::<bool>("NetworkingEnabled").await else {
        return empty;
    };
    let wireless_enabled = nm
        .get_property::<bool>("WirelessEnabled")
        .await
        .unwrap_or(false);
    let nm_state = nm.get_property::<u32>("State").await.unwrap_or(0);
    let connected = nm_state >= 50;

    // Map active connections by their connection settings path -> (active_path, id, type)
    let active_paths = nm
        .get_property::<Vec<OwnedObjectPath>>("ActiveConnections")
        .await
        .unwrap_or_default();
    let mut active_by_settings: HashMap<String, (String, String, String)> = HashMap::new();
    let mut active_by_path: HashMap<String, (String, String)> = HashMap::new();

    for ap in &active_paths {
        let Ok(ac) = Proxy::new(
            &conn,
            "org.freedesktop.NetworkManager",
            ap.as_str(),
            "org.freedesktop.NetworkManager.Connection.Active",
        )
        .await
        else {
            continue;
        };
        let id = ac.get_property::<String>("Id").await.unwrap_or_default();
        let ctype = ac.get_property::<String>("Type").await.unwrap_or_default();
        let settings_path = ac
            .get_property::<OwnedObjectPath>("Connection")
            .await
            .map(|p| p.to_string())
            .unwrap_or_default();
        active_by_path.insert(ap.to_string(), (id.clone(), ctype.clone()));
        if !settings_path.is_empty() && settings_path != "/" {
            active_by_settings.insert(settings_path, (ap.to_string(), id, ctype));
        }
    }

    let dev_paths = nm
        .call::<_, _, Vec<OwnedObjectPath>>("GetDevices", &())
        .await
        .unwrap_or_default();
    let mut devices = Vec::new();
    let mut has_wifi = false;
    let mut primary_type = "none".to_string();

    for dp in dev_paths {
        let Ok(dev) = Proxy::new(
            &conn,
            "org.freedesktop.NetworkManager",
            dp.as_str(),
            "org.freedesktop.NetworkManager.Device",
        )
        .await
        else {
            continue;
        };
        let iface = dev
            .get_property::<String>("Interface")
            .await
            .unwrap_or_default();
        let dtype = dev.get_property::<u32>("DeviceType").await.unwrap_or(0);
        if is_virtual_noise_iface(&iface, dtype) {
            continue;
        }
        let state = dev.get_property::<u32>("State").await.unwrap_or(0);
        let type_str = nm_device_type_label(dtype).to_string();
        if dtype == 2 {
            has_wifi = true;
        }
        let ac_path = dev
            .get_property::<OwnedObjectPath>("ActiveConnection")
            .await
            .map(|p| p.to_string())
            .unwrap_or_default();
        let (ac_id, _) = active_by_path
            .get(&ac_path)
            .cloned()
            .unwrap_or_else(|| (String::new(), String::new()));

        if state == 100 && (primary_type == "none" || dtype == 1 || dtype == 2) {
            primary_type = type_str.clone();
        }
        devices.push(NetworkDevice {
            path: dp.to_string(),
            iface,
            device_type: type_str,
            state,
            state_label: nm_device_state_label(state).to_string(),
            active_connection_id: ac_id,
            active_connection_path: if ac_path == "/" {
                String::new()
            } else {
                ac_path
            },
        });
    }

    // List saved connections from Settings
    let mut connections = Vec::new();
    if let Ok(settings) = Proxy::new(
        &conn,
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager/Settings",
        "org.freedesktop.NetworkManager.Settings",
    )
    .await
    {
        if let Ok(cpaths) = settings
            .call::<_, _, Vec<OwnedObjectPath>>("ListConnections", &())
            .await
        {
            for cp in cpaths {
                let Ok(cproxy) = Proxy::new(
                    &conn,
                    "org.freedesktop.NetworkManager",
                    cp.as_str(),
                    "org.freedesktop.NetworkManager.Settings.Connection",
                )
                .await
                else {
                    continue;
                };
                type SettingsMap = HashMap<String, HashMap<String, OwnedValue>>;
                let Ok(smap) = cproxy.call::<_, _, SettingsMap>("GetSettings", &()).await else {
                    continue;
                };
                let Some(csec) = smap.get("connection") else {
                    continue;
                };
                let id = val_str(csec, "id");
                let uuid = val_str(csec, "uuid");
                let ctype = val_str(csec, "type");
                if id.is_empty()
                    || id == "lo"
                    || id.starts_with("docker")
                    || id.starts_with("virbr")
                    || ctype == "loopback"
                    || ctype == "bridge"
                {
                    continue;
                }
                let cp_str = cp.to_string();
                let (active, active_path) = match active_by_settings.get(&cp_str) {
                    Some((ap, _, _)) => (true, ap.clone()),
                    None => (false, String::new()),
                };
                connections.push(NetworkConnection {
                    path: cp_str,
                    uuid,
                    id,
                    conn_type: ctype,
                    active,
                    active_path,
                });
            }
        }
    }

    connections.sort_by(|a, b| {
        b.active
            .cmp(&a.active)
            .then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()))
    });

    NetworkState {
        available: true,
        networking_enabled,
        wireless_enabled,
        has_wifi,
        primary_type,
        connected,
        devices,
        connections,
    }
}

pub async fn toggle_network_connection(conn_path: &str, activate: bool) -> bool {
    if !conn_path.starts_with("/org/freedesktop/NetworkManager/") {
        return false;
    }
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Ok(nm) = Proxy::new(
        &conn,
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager",
        "org.freedesktop.NetworkManager",
    )
    .await
    else {
        return false;
    };

    if activate {
        let Ok(cpath) = ObjectPath::try_from(conn_path) else {
            return false;
        };
        let root = ObjectPath::try_from("/").unwrap();
        nm.call::<_, _, OwnedObjectPath>("ActivateConnection", &(cpath, root.clone(), root))
            .await
            .is_ok()
    } else {
        let Ok(apath) = ObjectPath::try_from(conn_path) else {
            return false;
        };
        nm.call::<_, _, ()>("DeactivateConnection", &(apath))
            .await
            .is_ok()
    }
}

pub async fn set_networking_enabled(enabled: bool) -> bool {
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Ok(nm) = Proxy::new(
        &conn,
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager",
        "org.freedesktop.NetworkManager",
    )
    .await
    else {
        return false;
    };
    nm.call::<_, _, ()>("Enable", &(enabled)).await.is_ok()
}

pub async fn set_wireless_enabled(enabled: bool) -> bool {
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Ok(nm) = Proxy::new(
        &conn,
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager",
        "org.freedesktop.NetworkManager",
    )
    .await
    else {
        return false;
    };
    nm.set_property("WirelessEnabled", enabled).await.is_ok()
}

// ---------------------------------------------------------------------------
// Power Profiles (org.freedesktop.UPower.PowerProfiles / net.hadess.PowerProfiles)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PowerProfileState {
    pub available: bool,
    pub active_profile: String,
    pub profiles: Vec<String>,
    pub performance_degraded: String,
}

async fn power_profiles_proxy(conn: &Connection) -> Option<Proxy<'static>> {
    let candidates = [
        (
            "org.freedesktop.UPower.PowerProfiles",
            "/org/freedesktop/UPower/PowerProfiles",
            "org.freedesktop.UPower.PowerProfiles",
        ),
        (
            "net.hadess.PowerProfiles",
            "/net/hadess/PowerProfiles",
            "net.hadess.PowerProfiles",
        ),
    ];
    for (dest, path, iface) in candidates {
        if let Ok(p) = Proxy::new(conn, dest, path, iface).await {
            if p.get_property::<String>("ActiveProfile").await.is_ok() {
                return Some(p);
            }
        }
    }
    None
}

pub async fn get_power_profile_state() -> PowerProfileState {
    let empty = PowerProfileState {
        available: false,
        active_profile: "balanced".to_string(),
        profiles: Vec::new(),
        performance_degraded: String::new(),
    };
    let Ok(conn) = Connection::system().await else {
        return empty;
    };
    let Some(proxy) = power_profiles_proxy(&conn).await else {
        return empty;
    };
    let active_profile = proxy
        .get_property::<String>("ActiveProfile")
        .await
        .unwrap_or_else(|_| "balanced".to_string());
    let performance_degraded = proxy
        .get_property::<String>("PerformanceDegraded")
        .await
        .unwrap_or_default();
    let raw_profiles = proxy
        .get_property::<Vec<HashMap<String, OwnedValue>>>("Profiles")
        .await
        .unwrap_or_default();
    let mut profiles: Vec<String> = raw_profiles
        .into_iter()
        .filter_map(|m| {
            m.get("Profile")
                .and_then(|v| <&str>::try_from(v).ok())
                .map(|s| s.to_string())
        })
        .collect();
    if profiles.is_empty() {
        profiles = vec![
            "performance".to_string(),
            "balanced".to_string(),
            "power-saver".to_string(),
        ];
    }
    PowerProfileState {
        available: true,
        active_profile,
        profiles,
        performance_degraded,
    }
}

pub async fn set_power_profile(profile: &str) -> bool {
    if !matches!(profile, "performance" | "balanced" | "power-saver") {
        return false;
    }
    let Ok(conn) = Connection::system().await else {
        return false;
    };
    let Some(proxy) = power_profiles_proxy(&conn).await else {
        return false;
    };
    proxy
        .set_property("ActiveProfile", Value::from(profile))
        .await
        .is_ok()
}

// ---------------------------------------------------------------------------
// Volume (wpctl fallback for PipeWire/WirePlumber)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct VolumeState {
    pub available: bool,
    pub volume: f64,
    pub muted: bool,
}

pub fn parse_wpctl_volume(output: &str) -> Option<(f64, bool)> {
    // Expected: "Volume: 0.75" or "Volume: 0.75 [MUTED]"
    let trimmed = output.trim();
    let rest = trimmed.strip_prefix("Volume:")?.trim();
    let muted = rest.contains("[MUTED]");
    let num_str = rest.split_whitespace().next()?;
    let vol: f64 = num_str.parse().ok()?;
    if !vol.is_finite() || vol < 0.0 {
        return None;
    }
    Some((vol.clamp(0.0, 1.5), muted))
}

pub fn get_volume_state() -> VolumeState {
    if let Ok(out) = Command::new("wpctl")
        .args(["get-volume", "@DEFAULT_AUDIO_SINK@"])
        .output()
    {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout);
            if let Some((volume, muted)) = parse_wpctl_volume(&s) {
                return VolumeState {
                    available: true,
                    volume,
                    muted,
                };
            }
        }
    }
    VolumeState {
        available: false,
        volume: 0.0,
        muted: false,
    }
}

pub fn set_volume(volume: f64) -> bool {
    if !volume.is_finite() {
        return false;
    }
    let clamped = volume.clamp(0.0, 1.0);
    let val = format!("{clamped:.2}");
    Command::new("wpctl")
        .args(["set-volume", "@DEFAULT_AUDIO_SINK@", &val])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn toggle_mute() -> bool {
    Command::new("wpctl")
        .args(["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Display Mode (Light / Dark / Night) & Do Not Disturb
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DisplayAndDndState {
    pub mode: String,
    pub color_scheme: String,
    pub night_light: bool,
    pub dnd: bool,
}

pub fn compute_display_mode(color_scheme: &str, night_light: bool) -> &'static str {
    if night_light {
        "night"
    } else if color_scheme.trim_matches('\'') == "prefer-dark" {
        "dark"
    } else {
        "light"
    }
}

pub fn display_mode_targets(mode: &str) -> Option<(&'static str, bool)> {
    match mode {
        "light" => Some(("default", false)),
        "dark" => Some(("prefer-dark", false)),
        "night" => Some(("prefer-dark", true)),
        _ => None,
    }
}

fn gsettings_get(schema: &str, key: &str) -> String {
    Command::new("gsettings")
        .args(["get", schema, key])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

fn gsettings_set(schema: &str, key: &str, val: &str) -> bool {
    Command::new("gsettings")
        .args(["set", schema, key, val])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn get_display_and_dnd_state() -> DisplayAndDndState {
    let raw_scheme = gsettings_get("org.gnome.desktop.interface", "color-scheme");
    let color_scheme = raw_scheme.trim_matches('\'').to_string();
    let night_light = gsettings_get("org.gnome.settings-daemon.plugins.color", "night-light-enabled")
        == "true";
    let show_banners =
        gsettings_get("org.gnome.desktop.notifications", "show-banners") != "false";
    let mode = compute_display_mode(&color_scheme, night_light).to_string();
    DisplayAndDndState {
        mode,
        color_scheme,
        night_light,
        dnd: !show_banners,
    }
}

pub fn set_display_mode(mode: &str) -> bool {
    let Some((scheme, night_light)) = display_mode_targets(mode) else {
        return false;
    };
    let ok1 = gsettings_set("org.gnome.desktop.interface", "color-scheme", scheme);
    let ok2 = gsettings_set(
        "org.gnome.settings-daemon.plugins.color",
        "night-light-enabled",
        if night_light { "true" } else { "false" },
    );
    ok1 && ok2
}

pub fn set_dnd(enabled: bool) -> bool {
    gsettings_set(
        "org.gnome.desktop.notifications",
        "show-banners",
        if enabled { "false" } else { "true" },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn battery_icon_ranges_are_monotonic() {
        assert_eq!(battery_icon_for_pct(0), "battery-level-0-symbolic");
        assert_eq!(battery_icon_for_pct(10), "battery-level-0-symbolic");
        assert_eq!(battery_icon_for_pct(15), "battery-level-20-symbolic");
        assert_eq!(battery_icon_for_pct(30), "battery-level-30-symbolic");
        assert_eq!(battery_icon_for_pct(50), "battery-level-50-symbolic");
        assert_eq!(battery_icon_for_pct(70), "battery-level-70-symbolic");
        assert_eq!(battery_icon_for_pct(85), "battery-level-90-symbolic");
        assert_eq!(battery_icon_for_pct(100), "battery-level-100-symbolic");
    }

    #[test]
    fn upower_battery_matches_native_path_then_serial() {
        let entries = vec![
            UpowerBatteryEntry {
                native_path: "/org/bluez/hci0/dev_E8_85_EF_F7_B7_10".into(),
                serial: "E8:85:EF:F7:B7:10".into(),
                percentage: 50,
            },
            UpowerBatteryEntry {
                native_path: String::new(),
                serial: "40:1b:5f:87:4f:7f".into(),
                percentage: 80,
            },
        ];
        assert_eq!(
            match_upower_battery("/org/bluez/hci0/dev_E8_85_EF_F7_B7_10", "E8:85:EF:F7:B7:10", &entries),
            Some(50)
        );
        assert_eq!(
            match_upower_battery("/org/bluez/hci0/dev_40_1B_5F_87_4F_7F", "40:1B:5F:87:4F:7F", &entries),
            Some(80)
        );
        assert_eq!(
            match_upower_battery("/org/bluez/hci0/dev_08_EB_ED_83_32_13", "08:EB:ED:83:32:13", &entries),
            None
        );
    }

    #[test]
    fn bluetooth_device_sorting_puts_connected_first() {
        let mut devs = vec![
            BluetoothDevice {
                path: "/a".into(),
                address: "AA".into(),
                name: "Alpha".into(),
                icon: "audio-headset-symbolic".into(),
                paired: true,
                connected: false,
                trusted: true,
                battery_percentage: None,
                battery_icon: None,
            },
            BluetoothDevice {
                path: "/b".into(),
                address: "BB".into(),
                name: "Babelfish".into(),
                icon: "audio-headset-symbolic".into(),
                paired: true,
                connected: true,
                trusted: true,
                battery_percentage: Some(50),
                battery_icon: Some("battery-level-50-symbolic".into()),
            },
        ];
        sort_bluetooth_devices(&mut devs);
        assert_eq!(devs[0].name, "Babelfish");
        assert_eq!(devs[0].battery_percentage, Some(50));
        assert_eq!(devs[1].name, "Alpha");
    }

    #[test]
    fn parse_wpctl_volume_handles_muted_and_normal() {
        assert_eq!(parse_wpctl_volume("Volume: 0.50\n"), Some((0.50, false)));
        assert_eq!(
            parse_wpctl_volume("Volume: 1.00 [MUTED]\n"),
            Some((1.00, true))
        );
        assert_eq!(parse_wpctl_volume("Volume: 0.00"), Some((0.0, false)));
        assert_eq!(parse_wpctl_volume("not a volume"), None);
    }

    #[test]
    fn display_mode_mapping_and_derivation() {
        assert_eq!(compute_display_mode("default", false), "light");
        assert_eq!(compute_display_mode("prefer-dark", false), "dark");
        assert_eq!(compute_display_mode("prefer-dark", true), "night");
        assert_eq!(compute_display_mode("default", true), "night");
        assert_eq!(display_mode_targets("light"), Some(("default", false)));
        assert_eq!(display_mode_targets("dark"), Some(("prefer-dark", false)));
        assert_eq!(display_mode_targets("night"), Some(("prefer-dark", true)));
        assert_eq!(display_mode_targets("invalid"), None);
    }

    #[test]
    fn virtual_noise_interfaces_are_filtered() {
        assert!(is_virtual_noise_iface("lo", 14));
        assert!(is_virtual_noise_iface("docker0", 13));
        assert!(is_virtual_noise_iface("virbr0", 13));
        assert!(!is_virtual_noise_iface("enp0s25", 1));
        assert!(!is_virtual_noise_iface("wlan0", 2));
        assert!(!is_virtual_noise_iface("ztqtiwvfuj", 16));
    }

    #[test]
    fn bluetooth_hardware_check_handles_missing_empty_and_present() {
        let base = std::env::temp_dir().join(format!(
            "ammonite-bt-hw-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        assert!(!has_bluetooth_hardware_in(&base));
        std::fs::create_dir_all(&base).unwrap();
        assert!(!has_bluetooth_hardware_in(&base));
        std::fs::create_dir_all(base.join("hci0")).unwrap();
        assert!(has_bluetooth_hardware_in(&base));
        let _ = std::fs::remove_dir_all(&base);
    }
}

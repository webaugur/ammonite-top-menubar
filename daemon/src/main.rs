// ammonite-menubar-daemon: shared Rust D-Bus backend for Ammonite Top Menubar.
// Bus: com.webaugur.AmmoniteMenubar at /com/webaugur/AmmoniteMenubar
// SPDX-License-Identifier: GPL-3.0-or-later

mod apps;
mod mac_config;
mod places;
mod system;
mod wake;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use zbus::object_server::SignalEmitter;
use zbus::{interface, message::Header, Connection};

const BUS_NAME: &str = "com.webaugur.AmmoniteMenubar";
const OBJECT_PATH: &str = "/com/webaugur/AmmoniteMenubar";

#[derive(Default)]
struct AbsorptionState {
    absorbing: bool,
    owner: Option<String>,
}

struct MenubarBackend {
    absorption: Arc<Mutex<AbsorptionState>>,
}

#[interface(name = "com.webaugur.AmmoniteMenubar")]
impl MenubarBackend {
    #[zbus(property)]
    async fn absorbing_shell_menus(&self) -> bool {
        self.absorption.lock().map(|s| s.absorbing).unwrap_or(false)
    }

    async fn set_absorbing_shell_menus(
        &self,
        absorbing: bool,
        #[zbus(header)] header: Header<'_>,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let sender = header.sender().map(|s| s.to_string());
        let changed = {
            let mut st = self.absorption.lock().unwrap();
            let prev = st.absorbing;
            st.absorbing = absorbing;
            st.owner = if absorbing { sender } else { None };
            prev != absorbing
        };
        if changed {
            self.absorbing_shell_menus_changed(&emitter).await?;
        }
        Ok(absorbing)
    }

    async fn get_applications_tree(&self, locale: String) -> zbus::fdo::Result<String> {
        let tree = tokio::task::spawn_blocking(move || apps::scan_applications(&locale))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        serde_json::to_string(&tree).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn launch_app(&self, desktop_id: String, action_id: String) -> zbus::fdo::Result<bool> {
        tokio::task::spawn_blocking(move || apps::launch_app(&desktop_id, &action_id))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn get_places_model(&self, _locale: String) -> zbus::fdo::Result<String> {
        let model = tokio::task::spawn_blocking(places::build_places_model)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        serde_json::to_string(&model).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn open_uri(&self, uri: String) -> zbus::fdo::Result<bool> {
        tokio::task::spawn_blocking(move || places::open_uri(&uri))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn unmount_mount(
        &self,
        target: String,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(move || places::unmount_mount(&target))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::places_changed(&emitter).await;
        }
        Ok(ok)
    }

    async fn eject_mount(
        &self,
        target: String,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(move || places::eject_mount(&target))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::places_changed(&emitter).await;
        }
        Ok(ok)
    }

    async fn clear_recent(
        &self,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(places::clear_recent)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::places_changed(&emitter).await;
        }
        Ok(ok)
    }

    #[zbus(signal)]
    async fn applications_changed(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;

    // --- System controls (Quick Settings breakup, issue #3) ---

    async fn get_bluetooth_state(&self) -> zbus::fdo::Result<String> {
        let state = system::get_bluetooth_state().await;
        serde_json::to_string(&state).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn set_bluetooth_powered(
        &self,
        powered: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::set_bluetooth_powered(powered).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "bluetooth").await;
        }
        Ok(ok)
    }

    async fn connect_bluetooth_device(
        &self,
        device_path: String,
        connect: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::connect_bluetooth_device(&device_path, connect).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "bluetooth").await;
        }
        Ok(ok)
    }

    async fn get_network_state(&self) -> zbus::fdo::Result<String> {
        let state = system::get_network_state().await;
        serde_json::to_string(&state).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn toggle_network_connection(
        &self,
        conn_path: String,
        activate: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::toggle_network_connection(&conn_path, activate).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "network").await;
        }
        Ok(ok)
    }

    async fn set_networking_enabled(
        &self,
        enabled: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::set_networking_enabled(enabled).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "network").await;
        }
        Ok(ok)
    }

    async fn set_wireless_enabled(
        &self,
        enabled: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::set_wireless_enabled(enabled).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "network").await;
        }
        Ok(ok)
    }

    async fn get_power_profile_state(&self) -> zbus::fdo::Result<String> {
        let state = system::get_power_profile_state().await;
        serde_json::to_string(&state).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn set_power_profile(
        &self,
        profile: String,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = system::set_power_profile(&profile).await;
        if ok {
            let _ = Self::system_state_changed(&emitter, "power-profile").await;
        }
        Ok(ok)
    }

    async fn get_volume_state(&self) -> zbus::fdo::Result<String> {
        let state = tokio::task::spawn_blocking(system::get_volume_state)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        serde_json::to_string(&state).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn set_volume(
        &self,
        volume: f64,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(move || system::set_volume(volume))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::system_state_changed(&emitter, "volume").await;
        }
        Ok(ok)
    }

    async fn toggle_mute(
        &self,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(system::toggle_mute)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::system_state_changed(&emitter, "volume").await;
        }
        Ok(ok)
    }

    async fn get_display_and_dnd_state(&self) -> zbus::fdo::Result<String> {
        let state = tokio::task::spawn_blocking(system::get_display_and_dnd_state)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        serde_json::to_string(&state).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn set_display_mode(
        &self,
        mode: String,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(move || system::set_display_mode(&mode))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::system_state_changed(&emitter, "display").await;
        }
        Ok(ok)
    }

    async fn set_dnd(
        &self,
        enabled: bool,
        #[zbus(signal_emitter)] emitter: SignalEmitter<'_>,
    ) -> zbus::fdo::Result<bool> {
        let ok = tokio::task::spawn_blocking(move || system::set_dnd(enabled))
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        if ok {
            let _ = Self::system_state_changed(&emitter, "dnd").await;
        }
        Ok(ok)
    }

    #[zbus(signal)]
    async fn places_changed(emitter: &SignalEmitter<'_>) -> zbus::Result<()>;

    async fn get_wake_hosts(&self) -> zbus::fdo::Result<String> {
        let hosts = tokio::task::spawn_blocking(wake::get_wake_hosts)
            .await
            .map_err(|e| zbus::fdo::Error::Failed(e.to_string()))?;
        serde_json::to_string(&hosts).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    async fn wake_host(&self, host_id: String) -> zbus::fdo::Result<String> {
        let res = wake::wake_host_by_id(&host_id).await;
        serde_json::to_string(&res).map_err(|e| zbus::fdo::Error::Failed(e.to_string()))
    }

    #[zbus(signal)]
    async fn system_state_changed(emitter: &SignalEmitter<'_>, subsystem: &str) -> zbus::Result<()>;
}

fn dir_fingerprint(paths: &[PathBuf]) -> HashMap<PathBuf, (Option<SystemTime>, usize)> {
    let mut fp = HashMap::new();
    for p in paths {
        let mtime = fs::metadata(p).and_then(|m| m.modified()).ok();
        let count = fs::read_dir(p).map(|it| it.count()).unwrap_or(0);
        fp.insert(p.clone(), (mtime, count));
    }
    fp
}

fn places_fingerprint() -> (Option<SystemTime>, Option<SystemTime>, String) {
    let home = env::var("HOME").map(PathBuf::from).unwrap_or_default();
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

    let bm_mtime = fs::metadata(config_home.join("gtk-3.0/bookmarks"))
        .and_then(|m| m.modified())
        .ok();
    let recent_mtime = fs::metadata(data_home.join("recently-used.xbel"))
        .and_then(|m| m.modified())
        .ok();
    let mounts_raw = fs::read_to_string("/proc/mounts").unwrap_or_default();
    (bm_mtime, recent_mtime, mounts_raw)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let absorption = Arc::new(Mutex::new(AbsorptionState::default()));
    let backend = MenubarBackend {
        absorption: Arc::clone(&absorption),
    };

    let conn = Connection::session().await?;
    conn.object_server().at(OBJECT_PATH, backend).await?;
    conn.request_name(BUS_NAME).await?;

    let conn_watch = conn.clone();
    let absorption_watch = Arc::clone(&absorption);
    tokio::spawn(async move {
        if let Ok(dbus_proxy) = zbus::fdo::DBusProxy::new(&conn_watch).await {
            if let Ok(mut stream) = dbus_proxy.receive_name_owner_changed().await {
                use futures_lite::StreamExt;
                while let Some(sig) = stream.next().await {
                    if let Ok(args) = sig.args() {
                        if args.new_owner().is_none() {
                            let old = args.name().as_str();
                            let reset = {
                                let mut st = absorption_watch.lock().unwrap();
                                if st.absorbing && st.owner.as_deref() == Some(old) {
                                    st.absorbing = false;
                                    st.owner = None;
                                    true
                                } else {
                                    false
                                }
                            };
                            if reset {
                                if let Ok(iface_ref) = conn_watch
                                    .object_server()
                                    .interface::<_, MenubarBackend>(OBJECT_PATH)
                                    .await
                                {
                                    let emitter = iface_ref.signal_emitter();
                                    let _ = iface_ref
                                        .get()
                                        .await
                                        .absorbing_shell_menus_changed(emitter)
                                        .await;
                                }
                            }
                        }
                    }
                }
            }
        }
    });

    // Learn and persist LAN MAC addresses at startup and periodically while hosts are awake.
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(wake::refresh_wake_cache).await;
        let mut wake_tick = tokio::time::interval(Duration::from_secs(60));
        wake_tick.tick().await;
        loop {
            wake_tick.tick().await;
            let _ = tokio::task::spawn_blocking(wake::refresh_wake_cache).await;
        }
    });

    let conn_poll = conn.clone();
    tokio::spawn(async move {
        let app_dirs = apps::xdg_application_dirs();
        let mut last_apps = dir_fingerprint(&app_dirs);
        let mut last_places = places_fingerprint();
        let mut tick = tokio::time::interval(Duration::from_secs(3));
        tick.tick().await;
        loop {
            tick.tick().await;
            let now_apps = dir_fingerprint(&app_dirs);
            if now_apps != last_apps {
                last_apps = now_apps;
                if let Ok(iface_ref) = conn_poll
                    .object_server()
                    .interface::<_, MenubarBackend>(OBJECT_PATH)
                    .await
                {
                    let _ = MenubarBackend::applications_changed(iface_ref.signal_emitter()).await;
                }
            }
            let now_places = places_fingerprint();
            if now_places != last_places {
                last_places = now_places;
                if let Ok(iface_ref) = conn_poll
                    .object_server()
                    .interface::<_, MenubarBackend>(OBJECT_PATH)
                    .await
                {
                    let _ = MenubarBackend::places_changed(iface_ref.signal_emitter()).await;
                }
            }
        }
    });

    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = sigterm.recv() => {}
    }
    Ok(())
}


# why-log: gnome-top-menubar

- 2026-12-11 (Pictor): Created reusable GNOME 50 top-panel menubar extension top-menubar@webaugur.com for David (t68u-t70u). Generic: reads _GTK_* window props, renders Gio.DBusMenuModel, activates via Gio.DBusActionGroup (app./win. prefixes only, as GTK exports). Owns com.webaugur.TopMenubar so apps (Ammonite first) can hide their in-window bar. Local repo only, no GitHub repo yet (per brief).

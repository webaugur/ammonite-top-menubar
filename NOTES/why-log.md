# why-log: ammonite-top-menubar (formerly gnome-top-menubar)

- 2026-12-11 (Pictor): Created reusable GNOME 50 top-panel menubar extension top-menubar@webaugur.com for David (t68u-t70u). Generic: reads _GTK_* window props, renders Gio.DBusMenuModel, activates via Gio.DBusActionGroup (app./win. prefixes only, as GTK exports). Owns com.webaugur.TopMenubar so apps (Ammonite first) can hide their in-window bar. Local repo only, no GitHub repo yet (per brief).

- 2026-12-17 (Indiana): Rebranded per David (t755u): GitHub repo gnome-top-menubar -> ammonite-top-menubar, local checkout moved to ~/Documents/Grok_Automation/ammonite-top-menubar, live symlink repointed, package renamed gnome-shell-extension-top-menubar -> ammonite-top-menubar with Replaces/Conflicts/Provides. UUID top-menubar@webaugur.com kept stable. Includes pushing the earlier revert b28b8b8 of the login-fade 4c33bd2.

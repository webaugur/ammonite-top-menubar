# Ammonite Top Menubar (top-menubar@webaugur.com)

Shell extension for GNOME Shell 50 that docks the focused window's GTK menubar into the top panel, right after Activities.

## How it works
- Uses the standard properties GTK sets on every `GtkApplicationWindow`: `_GTK_UNIQUE_BUS_NAME`, `_GTK_MENUBAR_OBJECT_PATH`, `_GTK_APPLICATION_OBJECT_PATH`, `_GTK_WINDOW_OBJECT_PATH` (read through `Meta.Window.get_gtk_*()`).
- Menus come from `Gio.DBusMenuModel` (org.gtk.Menus); actions from two `Gio.DBusActionGroup`s (org.gtk.Actions): `app.*` on the application path and `win.*` on the window path. Those are the only two prefixes GTK exports, so any other prefix shows disabled.
- Any app that calls `gtk_application_set_menubar()` works with no extra code.
- While enabled it owns `com.webaugur.TopMenubar` on the session bus. Apps can `g_bus_watch_name()` it and hide their in-window menu bar while it has an owner.

## Install (dev)
```
ln -s ~/Documents/Grok_Automation/ammonite-top-menubar/extension ~/.local/share/gnome-shell/extensions/top-menubar@webaugur.com
gnome-extensions enable top-menubar@webaugur.com   # on Wayland a new extension needs one logout/login first
```

## App side (GTK4, C)
```c
gtk_application_set_menubar (app, model);           /* exports org.gtk.Menus */
g_bus_watch_name (G_BUS_TYPE_SESSION, "com.webaugur.TopMenubar", 0,
                  on_docked, on_undocked, self, NULL); /* hide/show in-window bar */
```
Menu items should target `app.*` or `win.*` actions. Actions on other groups (inserted with `gtk_widget_insert_action_group`) are not exported; proxy them into the window's action map (action names may contain dots, e.g. `win.view.copy`).

## Package
The Debian package is ammonite-top-menubar. It replaces the former gnome-shell-extension-top-menubar
(Replaces/Conflicts/Provides), and the extension UUID stays top-menubar@webaugur.com.
The repository was renamed from webaugur/gnome-top-menubar to webaugur/ammonite-top-menubar on 2026-12-17.

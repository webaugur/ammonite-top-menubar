#!/usr/bin/env bash
# Build the ammonite-top-menubar .deb (Architecture: amd64):
# - top-menubar@webaugur.com GNOME Shell 50 extension (/usr/share/gnome-shell/extensions/)
# - ammonite-menubar-daemon Rust D-Bus backend (/usr/bin/ammonite-menubar-daemon)
# - D-Bus activation service + systemd user unit
# Usage: packaging/build-deb.sh [outdir]   (default: packaging/out)
# Needs no root (dpkg-deb --root-owner-group). Installs nothing.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$REPO/packaging/out}"
PKG=ammonite-top-menubar
OLD=gnome-shell-extension-top-menubar
UUID=top-menubar@webaugur.com
SRC="$REPO/extension"
DAEMON="$REPO/daemon"
ARCH="$(dpkg --print-architecture)"
DEBVER="${TOPMENUBAR_DEBVER:-2.2-14}"
EXTDIR=/usr/share/gnome-shell/extensions/$UUID
ROOT="${TMPDIR:-/tmp}/$PKG-root"

for f in metadata.json extension.js stylesheet.css; do
  [ -f "$SRC/$f" ] || { echo "ERROR: missing $SRC/$f" >&2; exit 1; }
done
python3 -m json.tool "$SRC/metadata.json" >/dev/null
[ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")" = "$UUID" ] \
  || { echo "ERROR: metadata.json uuid is not $UUID" >&2; exit 1; }

# Build release Rust daemon binary
( cd "$DAEMON" && cargo build --release )
BIN="$DAEMON/target/release/ammonite-menubar-daemon"
[ -x "$BIN" ] || { echo "ERROR: missing compiled daemon binary $BIN" >&2; exit 1; }

rm -rf "$ROOT"
mkdir -p "$ROOT/DEBIAN" \
  "$ROOT$EXTDIR" \
  "$ROOT/usr/bin" \
  "$ROOT/usr/share/dbus-1/services" \
  "$ROOT/usr/lib/systemd/user" \
  "$ROOT/usr/share/doc/$PKG"

install -m 644 "$SRC/metadata.json" "$SRC/extension.js" "$SRC/stylesheet.css" "$ROOT$EXTDIR/"
install -m 755 "$BIN" "$ROOT/usr/bin/ammonite-menubar-daemon"
install -m 644 "$DAEMON/data/com.webaugur.AmmoniteMenubar.service" "$ROOT/usr/share/dbus-1/services/"
install -m 644 "$DAEMON/data/ammonite-menubar-daemon.service" "$ROOT/usr/lib/systemd/user/"
# Start the backend for every user at graphical login, without calling systemctl.
mkdir -p "$ROOT/usr/lib/systemd/user/graphical-session.target.wants"
ln -s ../ammonite-menubar-daemon.service "$ROOT/usr/lib/systemd/user/graphical-session.target.wants/ammonite-menubar-daemon.service"

cat > "$ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = configure ]; then
  echo "ammonite-top-menubar: extension and ammonite-menubar-daemon installed (log out/in on Wayland to load updated Shell extension)"
fi
exit 0
EOF
chmod 755 "$ROOT" "$ROOT/DEBIAN" "$ROOT/DEBIAN/postinst"
sh -n "$ROOT/DEBIAN/postinst"

cat > "$ROOT/usr/share/doc/$PKG/copyright" <<'EOF'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: ammonite-top-menubar
Source: https://github.com/webaugur/ammonite-top-menubar

Files: *
Copyright: 2026 David L Norris <dave@webaugur.com>
License: GPL-3.0-or-later
 This program is free software: you can redistribute it and/or modify
 it under the terms of the GNU General Public License as published by
 the Free Software Foundation, either version 3 of the License, or
 (at your option) any later version.
 .
 On Debian and Ubuntu systems the full text of the GNU General Public
 License version 3 can be found in /usr/share/common-licenses/GPL-3.
EOF

cat > "$ROOT/usr/share/doc/$PKG/changelog.Debian" <<EOF
$PKG ($DEBVER) stable; urgency=medium

  * 2.2-14: read and maintain Wake-on-LAN MAC addresses in ~/.ssh/config
    (# ammonite-mac), migrating previously learned addresses and reporting
    hardware changes without overwriting stored addresses.

 -- David L Norris <dave@webaugur.com>  $(date -R)

$PKG (2.2-13) stable; urgency=medium

  * 2.2-13: enable ammonite-menubar-daemon by default for every graphical
    session with a packaged graphical-session.target.wants symlink. D-Bus
    activation remains available.

 -- David L Norris <dave@webaugur.com>  $(date -R)

$PKG (2.2-12) stable; urgency=medium

  * 2.2-12: stop D-Bus activating org.bluez on machines without Bluetooth
    hardware (webaugur/ammonite-top-menubar#11) by checking /sys/class/bluetooth
    for adapters before calling BlueZ; machines with Bluetooth (or USB adapters
    plugged in later) keep working normally. Also add a Wake cascading flyout
    submenu inside the Power menu listing local LAN hosts from ~/.ssh/config,
    with automatic persistent MAC learning from ip neigh into
    ~/.local/state/ammonite/wake-hosts.json and non-blocking 5-packet UDP
    port 9 Wake-on-LAN broadcasts.

  * 2.2-11: opening a top menubar menu by click no longer crashes gnome-shell
    (SIGSEGV in clutter_stage_grab, session dropped to login and extensions
    disabled) (#10). The 2.2-10 hover-switch called menu.open() synchronously
    from captured-event, which could change the modal menu grab while the
    button press still held its implicit grab; mutter then ran
    cleanup_implicit_grab() on a sprite whose implicit_grab_actor was already
    NULL. The switch now runs from a GLib idle after the event is delivered and
    never while a pointer button is held. The hit test is half-open so the
    shared edge pixel between the Ammonite and Applications buttons belongs to
    one button only, and disposed panel buttons are skipped.

  * 2.2-10: switching from the top-left Ammonite menu to Applications by hover
    is instant again; menus switch by pointer position instead of relying only
    on the ENTER crossing event (#9).

  * 2.2-9: top-left Ammonite menu drops Open Parent, and shows Back/Forward
    only when the focused Ammonite Files window is a browser-mode window
    (win.ammonite-spatial from ammonite-shell >= 0.4.18 is false). In spatial
    mode the rows and their separator are omitted (#8).

  * 2.2-8: Power menu (and Power Mode / Display Mode) visible again on the
    1366px top panel (#7). GNOME Shell gives the panel right box at most half
    the panel width (683px on 1366px); enabling ammonite-tv-remote made the
    right-side indicators need ~827px, so Power Mode, Display Mode and Power
    were drawn past the right screen edge. The extension now watches
    _rightBox notify::allocation and, when the box is narrower than its natural
    width, re-allocates it at its natural width growing left into the empty
    space between the left menus and the right indicators (never past the left
    box), keeping Power flush with the right screen edge. Right-side items now
    flow freely from the right toward the left instead of being confined to the
    right half. The hook is disconnected and the panel relaid out on disable.

  * 2.2-6: keyboard layout switcher in the top bar shows its full short name
    (en, fr, de, chr) instead of ".." (#5). GNOME Shell 50 St.Labels ellipsize
    END by default, so the layout label could shrink to the ellipsis when the
    right panel box was squeezed; the extension now sets ellipsize NONE on the
    keyboard indicator labels while enabled and restores it on disable.

  * 2.2-5: Top bar, panel menus and Ubuntu Dock follow GNOME Light/Dark; gtk-theme paired with color-scheme
  * 2.2-4: Recent Documents is a flyout always at the top of the Ammonite
    (Favorites) menu, with a separator below it, instead of sitting at the
    bottom (David). Clicking the Recent Documents row opens recent:/// in
    Ammonite Files (navigating the focused Ammonite window when there is one,
    otherwise via ammonite-menubar-daemon -> ammonite-shell) and closes the
    menu; hovering still opens the flyout, and items inside the flyout still
    open their files.

  * 2.2-3: the Power menu is clickable in the extreme upper-right corner pixel
    (David t798u). A cursor slammed into that corner is clamped to the right
    boundary (x == monitor width), which falls through to the stage; a stage
    button-press handler now toggles the Power menu for primary clicks there.

  * 2.2-2: classic cascading flyout submenus (David: menus should disclose on
    hover and expand to the right, not into an inline accordion):
    - Applications categories, Favorites > Recent Documents, and GTK app-menu
      submenus (org.gtk.Menus, nested) open as flyouts to the right of the
      parent menu on hover (~80 ms delay; diagonal-aim guard keeps the open
      flyout while the pointer moves into it), with monitor clamping,
      right-edge flip, and wheel/touchpad scrolling for tall flyouts.
    - Parent menu size and position stay unchanged when a flyout opens; the
      parent row stays highlighted while its flyout is open.
    - Click opens a flyout without collapsing it; Right/Enter open and focus
      the flyout, Left/Escape close only the innermost flyout.
    - Flyouts are children of the top-level menu, so closing the menu hides
      every flyout; disable() leaves no flyout actors behind.

  * Break up GNOME Quick Settings into standalone right-side icon menus (#3):
    - Integrated inline 3x-width (48px) volume slider with Audio Nanny
      (direct drag + wheel scroll, no duplicate speaker icon).
    - Added standalone Bluetooth menu with paired devices, connect/disconnect
      toggles, and battery icon + percentage (BlueZ Battery1 + UPower fallback).
    - Added standalone Network, Power Mode (power-profiles-daemon), and
      Display Mode (Light / Dark / Night with Night Light) menus.
    - Expanded 0px-right Power menu with Settings, Lock, Screenshot, Do Not
      Disturb toggle, Suspend, Log Out, Restart, divider, and Power Off.
    - Hidden monolithic Quick Settings card while enabled (restored cleanly
      on disable) and exposed system D-Bus backend in ammonite-menubar-daemon.
  * Phase 1 of webaugur/ammonite-top-menubar#1:
    - Added shared Rust D-Bus backend (ammonite-menubar-daemon) serving
      localized XDG Applications, Places/Favorites, mtime-cached instant
      Recent Documents, and AbsorbingShellMenus state.
    - Integrated Favorites (Ammonite shell icon at 0px, 0px) and Applications
      directly into top-menubar@webaugur.com with 0px left-edge clickable
      popups, aligned menu layout, mouse-wheel/touchpad scrolling, and
      unified Atk.Role.MENU_BAR accessibility tree.
    - Absorbed ammonite-shell Go/Places functionality with conditional hiding.

 -- David L Norris <dave@webaugur.com>  $(date -R)
EOF
gzip -9n -f "$ROOT/usr/share/doc/$PKG/changelog.Debian"

find "$ROOT/usr" -type d -exec chmod 755 {} +
find "$ROOT/usr/share" "$ROOT/usr/lib" -type f -exec chmod 644 {} +
chmod 755 "$ROOT/usr/bin/ammonite-menubar-daemon"
( cd "$ROOT" && find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums )

SIZE="$(du -ks "$ROOT/usr" | cut -f1)"
cat > "$ROOT/DEBIAN/control" <<EOF
Package: $PKG
Version: $DEBVER
Architecture: $ARCH
Maintainer: David L Norris <dave@webaugur.com>
Installed-Size: $SIZE
Depends: gnome-shell (>= 50), libc6
Replaces: $OLD
Conflicts: $OLD
Provides: $OLD
Section: gnome
Priority: optional
Homepage: https://github.com/webaugur/ammonite-top-menubar
Description: Ammonite Top Menubar: unified Applications, Favorites, and global app menus
 top-menubar@webaugur.com integrates the Ammonite Favorites (Places) icon at
 0px left, Applications menu, and the focused GTK application's exported
 menubar (org.gtk.Menus / org.gtk.Actions) on a shared Rust D-Bus backend
 (ammonite-menubar-daemon).
EOF

mkdir -p "$OUT"
DEB="$OUT/${PKG}_${DEBVER}_${ARCH}.deb"
dpkg-deb --root-owner-group --build "$ROOT" "$DEB" >/dev/null
echo "Built: $DEB"

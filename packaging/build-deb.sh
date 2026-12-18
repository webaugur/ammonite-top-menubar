#!/usr/bin/env bash
# Build the ammonite-top-menubar .deb (formerly gnome-shell-extension-top-menubar) (Architecture: all): the
# top-menubar@webaugur.com GNOME Shell 50 extension, installed system-wide in
# /usr/share/gnome-shell/extensions/.
# Usage: packaging/build-deb.sh [outdir]   (default: packaging/out)
# Needs no root (dpkg-deb --root-owner-group). Installs nothing.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$REPO/packaging/out}"
PKG=ammonite-top-menubar
OLD=gnome-shell-extension-top-menubar
UUID=top-menubar@webaugur.com
SRC="$REPO/extension"
# Version comes from metadata.json "version" (integer) -> <ver>.0-1 unless overridden.
META_VER="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$SRC/metadata.json")"
DEBVER="${TOPMENUBAR_DEBVER:-$META_VER.0-1}"
EXTDIR=/usr/share/gnome-shell/extensions/$UUID
ROOT="${TMPDIR:-/tmp}/$PKG-root"

for f in metadata.json extension.js stylesheet.css; do
  [ -f "$SRC/$f" ] || { echo "ERROR: missing $SRC/$f" >&2; exit 1; }
done
python3 -m json.tool "$SRC/metadata.json" >/dev/null
[ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")" = "$UUID" ] \
  || { echo "ERROR: metadata.json uuid is not $UUID" >&2; exit 1; }
# (extension.js is an ES module; node --check not applicable)

rm -rf "$ROOT"
mkdir -p "$ROOT/DEBIAN" "$ROOT$EXTDIR" "$ROOT/usr/share/doc/$PKG"
install -m 644 "$SRC/metadata.json" "$SRC/extension.js" "$SRC/stylesheet.css" "$ROOT$EXTDIR/"

cat > "$ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ "$1" = configure ]; then
  echo "top-menubar: enable per user with: gnome-extensions enable top-menubar@webaugur.com (Wayland needs one logout/login first)"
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

  * Renamed package to ammonite-top-menubar (replaces/conflicts/provides
    gnome-shell-extension-top-menubar). Packages the
    top-menubar@webaugur.com extension for GNOME Shell 50 (docks the
    focused GTK application's org.gtk.Menus menubar in the top panel and owns
    com.webaugur.TopMenubar on the session bus) system-wide, so it can be
    pulled in by ammonite-shell-all.

 -- David L Norris <dave@webaugur.com>  $(date -R)
EOF
gzip -9n -f "$ROOT/usr/share/doc/$PKG/changelog.Debian"

find "$ROOT/usr" -type d -exec chmod 755 {} +
find "$ROOT/usr" -type f -exec chmod 644 {} +
( cd "$ROOT" && find usr -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum > DEBIAN/md5sums )

SIZE="$(du -ks "$ROOT/usr" | cut -f1)"
cat > "$ROOT/DEBIAN/control" <<EOF
Package: $PKG
Version: $DEBVER
Architecture: all
Maintainer: David L Norris <dave@webaugur.com>
Installed-Size: $SIZE
Depends: gnome-shell (>= 50)
Replaces: $OLD
Conflicts: $OLD
Provides: $OLD
Section: gnome
Priority: optional
Homepage: https://github.com/webaugur/ammonite-top-menubar
Description: Ammonite Top Menubar: shell extension showing the focused app's menubar in the top panel
 top-menubar@webaugur.com docks the focused GTK application's exported
 menubar (org.gtk.Menus / org.gtk.Actions) in the top panel, right after
 Activities, like the classic GNOME 2 / macOS global menu. While enabled it
 owns com.webaugur.TopMenubar on the session bus so applications such as
 Ammonite can hide their in-window menu bar.
EOF

mkdir -p "$OUT"
DEB="$OUT/${PKG}_${DEBVER}_all.deb"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$REPO" log -1 --format=%ct)}" \
  dpkg-deb --root-owner-group -Zxz --build "$ROOT" "$DEB" >/dev/null
echo "Built: $DEB"

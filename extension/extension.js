// Ammonite Top Menubar: unified GNOME Shell 50 top panel menubar with
// Ammonite Favorites (0px left), Applications, focused GTK app menus,
// shell Go/Places absorption, wheel-scrollable menus, and accessibility tree.
// SPDX-License-Identifier: GPL-3.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const TOP_BUS_NAME = 'com.webaugur.TopMenubar';
const DAEMON_BUS = 'com.webaugur.AmmoniteMenubar';
const DAEMON_PATH = '/com/webaugur/AmmoniteMenubar';
const DAEMON_IFACE = 'com.webaugur.AmmoniteMenubar';

function stripMnemonic(label) {
    return (label ?? '').replace(/__/g, '\u0000').replace(/_/g, '').replace(/\u0000/g, '_');
}

function attr(model, index, name, type = null) {
    const v = model.get_item_attribute_value(index, name, type ? new GLib.VariantType(type) : null);
    return v ? v : null;
}

function getCurrentLocale() {
    return GLib.getenv('LC_MESSAGES') || GLib.getenv('LANG') || 'en_US.UTF-8';
}

function makeIcon(iconName, fallback = 'application-x-executable', size = 16) {
    const name = iconName && iconName.length > 0 ? iconName : fallback;
    if (name.startsWith('/')) {
        const file = Gio.File.new_for_path(name);
        return new St.Icon({
            gicon: new Gio.FileIcon({file}),
            icon_size: size,
            style_class: 'top-menubar-item-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
    }
    return new St.Icon({
        icon_name: name,
        fallback_icon_name: fallback,
        icon_size: size,
        style_class: 'top-menubar-item-icon',
        y_align: Clutter.ActorAlign.CENTER,
    });
}

function attachWheelScroll(scrollView) {
    if (!scrollView || scrollView._topMenubarWheelBound)
        return;
    scrollView._topMenubarWheelBound = true;

    scrollView.enable_mouse_scrolling = false;
    const onScroll = (_actor, event) => {
        const vadj = scrollView.vadjustment ?? scrollView.get_vscroll_bar?.()?.adjustment;
        if (!vadj)
            return Clutter.EVENT_PROPAGATE;
        const step = Math.max(vadj.step_increment || 32, 32);
        const dir = event.get_scroll_direction();
        let delta = 0;
        if (dir === Clutter.ScrollDirection.UP) {
            delta = -step * 2;
        } else if (dir === Clutter.ScrollDirection.DOWN) {
            delta = step * 2;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            delta = dy * step * 1.5;
        } else {
            return Clutter.EVENT_PROPAGATE;
        }
        const maxVal = Math.max(0, vadj.upper - vadj.page_size);
        // Not scrollable itself: let a parent scroll view handle the wheel.
        if (maxVal <= 0)
            return Clutter.EVENT_PROPAGATE;
        const next = Math.max(0, Math.min(maxVal, vadj.value + delta));
        vadj.value = next;
        return Clutter.EVENT_STOP;
    };
    // Capture so wheel/touchpad events delivered to child menu items are handled
    // here and never reach the parent menu.
    scrollView.connect('scroll-event', (actor, event) => {
        return onScroll(actor, event);
    });
    scrollView.connect('captured-event', (actor, event) => {
        if (event.type() !== Clutter.EventType.SCROLL)
            return Clutter.EVENT_PROPAGATE;
        // Ancestor scroll views see captured-event before nested ones. If the
        // pointer is over a nested scroll view that can still scroll, leave the
        // event for that submenu instead of scrolling the parent.
        let a = event.get_source();
        try {
            const [ex, ey] = event.get_coords();
            const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, ex, ey);
            if (picked)
                a = picked;
        } catch (e) {}
        while (a && a !== scrollView) {
            if (a instanceof St.ScrollView) {
                const inner = a.vadjustment ?? a.get_vscroll_bar?.()?.adjustment;
                if (inner && inner.upper > inner.page_size + 1)
                    return Clutter.EVENT_PROPAGATE;
            }
            a = a.get_parent();
        }
        return onScroll(actor, event);
    });
}

// Top-level PopupMenu is a BoxPointer whose bin holds menu.box directly: there
// is no St.ScrollView, so a Favorites/Applications menu taller than the screen
// could not scroll at all. Wrap menu.box in one, once.
function ensureTopLevelScrollView(menu) {
    if (menu._tmScrollView)
        return menu._tmScrollView;
    const box = menu?.box;
    const bin = box?.get_parent?.();
    if (!box || !bin)
        return null;
    if (bin instanceof St.ScrollView)
        return bin;
    const sv = new St.ScrollView({
        style_class: 'top-menubar-scroll',
        hscrollbar_policy: St.PolicyType.NEVER,
        vscrollbar_policy: St.PolicyType.AUTOMATIC,
        overlay_scrollbars: true,
        enable_mouse_scrolling: true,
        reactive: true,
    });
    bin.set_child(null);
    sv.set_child(box);
    bin.set_child(sv);
    menu._tmScrollView = sv;
    return sv;
}

function configureMenuScrolling(menu, maxHeightPx) {
    let scrollView = null;
    if (menu?.actor instanceof St.ScrollView)
        scrollView = menu.actor;
    else if (menu?.box?.get_parent?.() instanceof St.ScrollView)
        scrollView = menu.box.get_parent();
    else
        scrollView = ensureTopLevelScrollView(menu);
    if (scrollView instanceof St.ScrollView) {
        scrollView.hscrollbar_policy = St.PolicyType.NEVER;
        scrollView.vscrollbar_policy = St.PolicyType.AUTOMATIC;
        scrollView.overlay_scrollbars = true;
        scrollView.enable_mouse_scrolling = false;
        scrollView.reactive = true;
        scrollView.style = 'max-height: ' + maxHeightPx + 'px;';
        scrollView._tmMaxHeight = maxHeightPx;
        attachWheelScroll(scrollView);
        capSubmenuViewport(menu, scrollView, maxHeightPx);
    }
}

// An inline PopupSubMenu animates its height to its natural height and then
// calls set_height(-1). When the submenu sits inside a scrollable parent, the
// parent offers unlimited height, so CSS max-height is not enough: the submenu
// grows to its full content (Games reached 1366px), upper == page_size, and the
// wheel does nothing. Cap the viewport explicitly after the open animation.
function capSubmenuViewport(menu, scrollView, maxHeightPx) {
    if (!(menu?.actor instanceof St.ScrollView) || menu._tmCapBound)
        return;
    menu._tmCapBound = true;
    const cap = () => {
        if (!menu.isOpen)
            return;
        const maxH = scrollView._tmMaxHeight ?? maxHeightPx;
        const [, nat] = scrollView.get_preferred_height(-1);
        // preferred height is already capped by max-height when the limit applies;
        // compare against the child content instead.
        const child = scrollView.get_child?.() ?? menu.box;
        const [, childNat] = child.get_preferred_height(-1);
        if (childNat > maxH + 1) {
            if (Math.abs(scrollView.height - maxH) > 1)
                scrollView.set_height(maxH);
        } else if (scrollView.height !== -1) {
            scrollView.set_height(-1);
        }
    };
    menu.connect('open-state-changed', (_m, open) => {
        if (!open)
            return;
        cap();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 320, () => {
            cap();
            return GLib.SOURCE_REMOVE;
        });
    });
    scrollView.connect('notify::height', () => {
        // The open animation ends by restoring the natural height; re-cap.
        if (menu.isOpen)
            cap();
    });
}

export default class TopMenubarExtension extends Extension {
    enable() {
        this._handlers = [];
        this._subHandlers = [];
        this._buttons = [];
        this._key = null;
        this._renderId = 0;
        this._appsCache = null;
        this._placesCache = null;
        this._daemonProxy = null;
        this._daemonWatchId = 0;
        this._daemonSigIds = [];
        this._hiddenLegacy = new Map();

        this._enablePowerButton();

        // Unified top menubar root container at 0px left, 0px top with MENU_BAR a11y role
        this._menubarBox = new St.BoxLayout({
            style_class: 'top-menubar-root',
            y_align: Clutter.ActorAlign.FILL,
            accessible_role: Atk.Role.MENU_BAR,
            accessible_name: 'Top Menubar',
        });

        this._favBtn = this._createFavoritesButton();
        this._appsBtn = this._createApplicationsButton();
        this._appMenusBox = new St.BoxLayout({
            style_class: 'top-menubar-box',
            y_align: Clutter.ActorAlign.FILL,
        });

        this._menubarBox.add_child(this._favBtn.container);
        this._menubarBox.add_child(this._appsBtn.container);
        this._menubarBox.add_child(this._appMenusBox);

        Main.panel.menuManager.addMenu(this._favBtn.menu);
        Main.panel.menuManager.addMenu(this._appsBtn.menu);

        // Insert at index 0 of _leftBox so Favorites sits flush at 0px, 0px
        Main.panel._leftBox.insert_child_at_index(this._menubarBox, 0);

        // Visually hide legacy apps-menu/places-menu containers while active
        // (never disabling or altering those extensions; restored on disable()).
        this._hideLegacyMenus();
        this._extStateId = Main.extensionManager.connect('extension-state-changed', () => {
            this._hideLegacyMenus();
        });

        // Move clock from center to left edge of right box (preserved from 2.0)
        const clock = Main.panel.statusArea.dateMenu?.container;
        if (clock && clock.get_parent() === Main.panel._centerBox) {
            Main.panel._centerBox.remove_child(clock);
            Main.panel._rightBox.insert_child_at_index(clock, 0);
            this._clockMoved = true;
        }

        // Own com.webaugur.TopMenubar so ammonite-shell hides its in-window bar
        this._nameId = Gio.bus_own_name(
            Gio.BusType.SESSION,
            TOP_BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            null,
            null,
            null
        );

        // Connect to shared Rust D-Bus backend (ammonite-menubar-daemon)
        this._initDaemon();

        this._focusId = global.display.connect('notify::focus-window', () => this._sync());
        this._sync();
    }

    disable() {
        this._restorePins();
        this._setAbsorbing(false);
        this._teardownDaemon();
        this._disablePowerButton();

        if (this._extStateId) {
            Main.extensionManager.disconnect(this._extStateId);
            this._extStateId = 0;
        }
        this._restoreLegacyMenus();

        const clock = Main.panel.statusArea.dateMenu?.container;
        if (this._clockMoved && clock?.get_parent() === Main.panel._rightBox) {
            Main.panel._rightBox.remove_child(clock);
            Main.panel._centerBox.insert_child_at_index(clock, 0);
        }
        this._clockMoved = false;

        if (this._focusId) {
            global.display.disconnect(this._focusId);
            this._focusId = 0;
        }
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }

        this._clear();

        if (this._favBtn) {
            Main.panel.menuManager.removeMenu(this._favBtn.menu);
            this._favBtn.destroy();
            this._favBtn = null;
        }
        if (this._appsBtn) {
            Main.panel.menuManager.removeMenu(this._appsBtn.menu);
            this._appsBtn.destroy();
            this._appsBtn = null;
        }
        this._appMenusBox?.destroy();
        this._appMenusBox = null;
        this._menubarBox?.destroy();
        this._menubarBox = null;
    }

    // --- Legacy apps-menu / places-menu visual hiding (never disables extensions) ---

    _hideLegacyMenus() {
        for (const id of ['apps-menu', 'places-menu']) {
            const btn = Main.panel.statusArea[id];
            const container = btn?.container;
            if (!container || this._hiddenLegacy.get(id)?.container === container)
                continue;
            this._hiddenLegacy.set(id, {container, visible: container.visible});
            container.visible = false;
        }
    }

    _restoreLegacyMenus() {
        for (const {container, visible} of this._hiddenLegacy?.values() ?? []) {
            try {
                container.visible = visible;
            } catch (_e) {}
        }
        this._hiddenLegacy?.clear();
    }

    // --- Rust D-Bus backend (com.webaugur.AmmoniteMenubar) ---

    _initDaemon() {
        this._daemonWatchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            DAEMON_BUS,
            Gio.BusNameWatcherFlags.AUTO_START,
            () => this._connectDaemonProxy(),
            () => this._disconnectDaemonProxy()
        );
        // Kick off auto-activation immediately
        this._connectDaemonProxy();
    }

    _connectDaemonProxy() {
        if (this._daemonProxy)
            return;
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            null,
            DAEMON_BUS,
            DAEMON_PATH,
            DAEMON_IFACE,
            null,
            (_src, res) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    if (!this._menubarBox)
                        return; // extension already disabled
                    this._daemonProxy = proxy;
                    const sigId = proxy.connect('g-signal', (_p, _sender, signalName) => {
                        if (signalName === 'ApplicationsChanged')
                            this._refreshAppsCache();
                        else if (signalName === 'PlacesChanged')
                            this._refreshPlacesCache();
                    });
                    this._daemonSigIds.push([proxy, sigId]);
                    this._setAbsorbing(true);
                    this._refreshAppsCache();
                    this._refreshPlacesCache();
                } catch (e) {
                    console.warn(`top-menubar: failed to connect to ${DAEMON_BUS}: ${e.message}`);
                }
            }
        );
    }

    _disconnectDaemonProxy() {
        for (const [obj, id] of this._daemonSigIds) {
            try {
                obj.disconnect(id);
            } catch (_e) {}
        }
        this._daemonSigIds = [];
        this._daemonProxy = null;
    }

    _teardownDaemon() {
        if (this._daemonWatchId) {
            Gio.bus_unwatch_name(this._daemonWatchId);
            this._daemonWatchId = 0;
        }
        this._disconnectDaemonProxy();
    }

    _setAbsorbing(absorbing) {
        if (!this._daemonProxy)
            return;
        try {
            this._daemonProxy.call(
                'SetAbsorbingShellMenus',
                new GLib.Variant('(b)', [absorbing]),
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                null
            );
        } catch (_e) {}
    }

    _refreshAppsCache(onDone = null) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            'GetApplicationsTree',
            new GLib.Variant('(s)', [getCurrentLocale()]),
            Gio.DBusCallFlags.NONE,
            10000,
            null,
            (proxy, res) => {
                try {
                    const out = proxy.call_finish(res);
                    const [jsonStr] = out.deep_unpack();
                    this._appsCache = JSON.parse(jsonStr);
                    if (this._appsBtn && !this._appsBtn.menu.isOpen) {
                        const mon = Main.layoutManager.findMonitorForActor(this._appsBtn) ?? Main.layoutManager.primaryMonitor;
                        this._rebuildApplicationsMenu(this._appsBtn.menu, mon?.height ?? 768);
                    }
                    if (onDone)
                        onDone(this._appsCache);
                } catch (e) {
                    console.warn(`top-menubar: GetApplicationsTree error: ${e.message}`);
                }
            }
        );
    }

    _refreshPlacesCache(onDone = null) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            'GetPlacesModel',
            new GLib.Variant('(s)', [getCurrentLocale()]),
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (proxy, res) => {
                try {
                    const out = proxy.call_finish(res);
                    const [jsonStr] = out.deep_unpack();
                    this._placesCache = JSON.parse(jsonStr);
                    if (this._favBtn && !this._favBtn.menu.isOpen)
                        this._rebuildFavoritesMenu(this._favBtn.menu);
                    if (onDone)
                        onDone(this._placesCache);
                } catch (e) {
                    console.warn(`top-menubar: GetPlacesModel error: ${e.message}`);
                }
            }
        );
    }

    _launchApp(desktopId, actionId = '') {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            'LaunchApp',
            new GLib.Variant('(ss)', [desktopId, actionId]),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    }

    _openUri(uri) {
        // If focused window is Ammonite Files with win.slot.open-location, navigate it directly
        const slotOpen = this._resolve('win.slot.open-location');
        if (slotOpen && (uri.startsWith('file://') || uri.startsWith('trash:') ||
                uri.startsWith('computer:') || uri.startsWith('network:'))) {
            try {
                slotOpen.group.activate_action(slotOpen.name, new GLib.Variant('s', uri));
                return;
            } catch (_e) {}
        }
        if (this._daemonProxy) {
            this._daemonProxy.call(
                'OpenUri',
                new GLib.Variant('(s)', [uri]),
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                null
            );
        } else {
            try {
                Gio.AppInfo.launch_default_for_uri(uri, null);
            } catch (_e) {}
        }
    }

    _callDaemonBool(method, arg = null) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            method,
            arg !== null ? new GLib.Variant('(s)', [arg]) : null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    }

    // --- 0px Left-Edge & Aligned Popup Positioning ---

    // Deterministic edge pinning.
    //
    // BoxPointer._reposition() places the popup from its source actor and
    // clamps it to the monitor work area, so a left dock (workArea.x > 0) or
    // centering under Applications leaves the popup inset from the screen edge.
    // The previous fix nudged bp.translation_x, but BoxPointer.open() eases
    // translation_x back to 0, and get_transformed_position() includes the open
    // scale and the overview / workspace-switch zoom, so the nudge could be
    // undone or applied late (the popup sat at x=16 / x=84 for ~200 ms on
    // reopen, and sometimes stayed there).
    //
    // Instead, wrap this BoxPointer's own _reposition(). It runs inside
    // vfunc_allocate and writes the popup's allocation origin, so the pin is
    // part of layout: it is in place on the first frame, cannot be eased away,
    // and is recomputed on every relayout from allocation boxes (layout
    // coordinates, not affected by scale or zoom).
    _contentOffsetX(bp, target) {
        let off = 0;
        let a = target;
        while (a && a !== bp) {
            off += a.get_allocation_box().x1;
            a = a.get_parent();
        }
        return a === bp ? off : null;
    }

    _stageLayoutX(actor) {
        let x = 0;
        let a = actor;
        while (a && a !== global.stage) {
            x += a.get_allocation_box().x1;
            a = a.get_parent();
        }
        return x;
    }

    _attachPin(menu, button, desiredContentStageX) {
        const bp = menu._boxPointer;
        if (!bp || bp._tmOrigReposition)
            return;
        bp._tmOrigReposition = bp._reposition;
        const self = this;
        bp._reposition = function (allocationBox) {
            bp._tmOrigReposition.call(bp, allocationBox);
            try {
                const target = menu.box ?? bp.bin;
                if (!target)
                    return;
                const off = self._contentOffsetX(bp, target);
                if (off === null)
                    return;
                const want = desiredContentStageX(bp, target);
                if (want === null || !Number.isFinite(want))
                    return;
                // allocationBox is in the parent's coordinates. Map it to the
                // stage with the parent's current layout offset, derived from
                // the previous allocation (allocation boxes ignore scale/zoom).
                const parent = bp.get_parent();
                const parentStage = parent && parent !== global.stage ? self._stageLayoutX(parent) : 0;
                const contentStage = allocationBox.x1 + parentStage + off;
                const dx = want - contentStage;
                if (!Number.isFinite(dx) || Math.abs(dx) < 0.5)
                    return;
                const newX = Math.round(allocationBox.x1 + dx);
                const newY = allocationBox.y1;
                if (!Number.isFinite(newX) || !Number.isFinite(newY))
                    return;
                allocationBox.set_origin(newX, newY);
            } catch (e) {
                // Never break layout; leave BoxPointer's own position.
            }
        };
        (this._pinnedBps ??= []).push(bp);
        bp.queue_relayout();
    }

    _restorePins() {
        for (const bp of this._pinnedBps ?? []) {
            if (bp._tmOrigReposition) {
                bp._reposition = bp._tmOrigReposition;
                delete bp._tmOrigReposition;
            }
        }
        this._pinnedBps = [];
    }

    _pinEdge(menu, button, edge) {
        menu.actor.add_style_class_name('top-menubar-popup');
        if (edge === 'left')
            menu.actor.add_style_class_name('top-menubar-left-menu');
        this._attachPin(menu, button, (bp, target) => {
            const mon = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
            if (edge === 'left')
                return mon.x;
            const tw = target.get_allocation_box().get_width();
            return (mon.x + mon.width) - tw;
        });
    }

    _pinLeftEdge(menu, button) {
        this._pinEdge(menu, button, 'left');
    }

    _alignUnderButton(menu, button) {
        menu.actor.add_style_class_name('top-menubar-popup');
        this._attachPin(menu, button, (bp, target) => {
            if (!button.has_allocation())
                return null;
            const tw = target.get_allocation_box().get_width();
            const mon = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
            const bx = this._stageLayoutX(button);
            return Math.max(mon.x, Math.min(bx, mon.x + mon.width - tw));
        });
    }

    // --- Favorites Button (Ammonite shell icon at 0px, 0px) ---

    _createFavoritesButton() {
        const btn = new PanelMenu.Button(0.0, 'Favorites', false);
        btn.add_style_class_name('top-menubar-favorites-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Favorites';

        const icon = new St.Icon({
            icon_name: 'com.webaugur.Ammonite',
            fallback_icon_name: 'com.webaugur.Ammonite-symbolic',
            icon_size: 18,
            style_class: 'top-menubar-ammonite-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.add_child(icon);

        this._pinLeftEdge(btn.menu, btn);
        this._rebuildFavoritesMenu(btn.menu);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                return;
            const mon = Main.layoutManager.findMonitorForActor(btn) ?? Main.layoutManager.primaryMonitor;
            configureMenuScrolling(btn.menu, Math.max(300, Math.floor(mon.height * 0.82)));
            this._rebuildFavoritesMenu(btn.menu);
            this._refreshPlacesCache();
        });
        return btn;
    }

    _makeIconMenuItem(label, iconName, fallbackIcon, onActivate, tooltip = '') {
        const item = new PopupMenu.PopupMenuItem(label);
        item.add_style_class_name('top-menubar-item');
        item.accessible_role = Atk.Role.MENU_ITEM;
        item.accessible_name = tooltip ? `${label} — ${tooltip}` : label;
        const icon = makeIcon(iconName, fallbackIcon, 16);
        item.insert_child_at_index(icon, 1);
        item.connect('activate', onActivate);
        return item;
    }

    _rebuildFavoritesMenu(menu) {
        menu.removeAll();

        // 1. Absorbed Go navigation actions when Ammonite Files is focused
        const back = this._resolve('win.slot.back');
        const fwd = this._resolve('win.slot.forward');
        const up = this._resolve('win.slot.up');
        if (back || fwd || up) {
            for (const [lbl, iconName, resolved] of [
                ['Back', 'go-previous-symbolic', back],
                ['Forward', 'go-next-symbolic', fwd],
                ['Open Parent', 'go-up-symbolic', up],
            ]) {
                if (!resolved)
                    continue;
                const mi = this._makeIconMenuItem(lbl, iconName, 'go-next-symbolic', () => {
                    resolved.group.activate_action(resolved.name, null);
                });
                mi.setSensitive(resolved.group.get_action_enabled(resolved.name));
                menu.addMenuItem(mi);
            }
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        const model = this._placesCache;
        if (!model) {
            const loading = new PopupMenu.PopupMenuItem('Loading Favorites…');
            loading.setSensitive(false);
            menu.addMenuItem(loading);
            this._refreshPlacesCache(() => {
                if (menu.isOpen)
                    this._rebuildFavoritesMenu(menu);
            });
            return;
        }

        // 2. Special Places (Home, Desktop, Documents, Downloads, Music, Pictures, Videos, Trash)
        for (const place of model.special ?? []) {
            menu.addMenuItem(this._makeIconMenuItem(
                place.name,
                place.icon,
                'folder',
                () => this._openUri(place.uri)
            ));
        }

        // 3. GTK Bookmarks
        if (model.bookmarks?.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            for (const bm of model.bookmarks) {
                menu.addMenuItem(this._makeIconMenuItem(
                    bm.name,
                    bm.icon,
                    'folder',
                    () => this._openUri(bm.uri)
                ));
            }
        }

        // 4. Mounted Volumes & Network Shares (with inline unmount/eject button)
        if (model.mounts?.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            for (const mnt of model.mounts) {
                const mi = this._makeIconMenuItem(
                    mnt.name,
                    mnt.icon,
                    'drive-removable-media',
                    () => this._openUri(mnt.uri)
                );
                if (mnt.can_eject || mnt.can_unmount) {
                    const ejectBtn = new St.Button({
                        style_class: 'top-menubar-eject-btn',
                        accessible_name: mnt.can_eject ? `Eject ${mnt.name}` : `Unmount ${mnt.name}`,
                        y_align: Clutter.ActorAlign.CENTER,
                        x_expand: true,
                        x_align: Clutter.ActorAlign.END,
                        child: new St.Icon({
                            icon_name: 'media-eject-symbolic',
                            icon_size: 14,
                        }),
                    });
                    ejectBtn.connect('clicked', () => {
                        this._callDaemonBool(mnt.can_eject ? 'EjectMount' : 'UnmountMount', mnt.mount_path);
                        menu.close();
                    });
                    mi.add_child(ejectBtn);
                }
                menu.addMenuItem(mi);
            }
        }

        // 5. Computer & Network
        if (model.network?.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            for (const net of model.network) {
                menu.addMenuItem(this._makeIconMenuItem(
                    net.name,
                    net.icon,
                    'network-workgroup',
                    () => this._openUri(net.uri)
                ));
            }
        }

        // 6. Recent Documents (instant open from pre-parsed mtime-cached daemon list)
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const recentSub = new PopupMenu.PopupSubMenuMenuItem('Recent Documents', true);
        recentSub.icon.icon_name = 'document-open-recent-symbolic';
        recentSub.add_style_class_name('top-menubar-item');
        recentSub.accessible_role = Atk.Role.MENU;
        recentSub.accessible_name = 'Recent Documents';
        const recentItems = model.recent ?? [];
        if (recentItems.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('No Recent Documents');
            empty.setSensitive(false);
            recentSub.menu.addMenuItem(empty);
        } else {
            for (const rec of recentItems) {
                recentSub.menu.addMenuItem(this._makeIconMenuItem(
                    rec.name,
                    'text-x-generic-symbolic',
                    'text-x-generic-symbolic',
                    () => this._openUri(rec.uri)
                ));
            }
            recentSub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            recentSub.menu.addMenuItem(this._makeIconMenuItem(
                'Clear Recent Documents',
                'edit-clear-all-symbolic',
                'edit-clear-symbolic',
                () => this._callDaemonBool('ClearRecent')
            ));
        }
        configureMenuScrolling(recentSub.menu, 360);
        menu.addMenuItem(recentSub);
    }

    // --- Applications Button (flush 0px left popup, wheel-scrollable submenus) ---

    _createApplicationsButton() {
        const btn = new PanelMenu.Button(0.0, 'Applications', false);
        btn.add_style_class_name('top-menubar-apps-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Applications';
        btn.add_child(new St.Label({
            text: 'Applications',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._pinLeftEdge(btn.menu, btn);
        this._rebuildApplicationsMenu(btn.menu, 768);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                return;
            const mon = Main.layoutManager.findMonitorForActor(btn) ?? Main.layoutManager.primaryMonitor;
            configureMenuScrolling(btn.menu, Math.max(300, Math.floor(mon.height * 0.82)));
            this._rebuildApplicationsMenu(btn.menu, mon.height);
        });
        return btn;
    }

    _rebuildApplicationsMenu(menu, monHeight) {
        menu.removeAll();
        const tree = this._appsCache;
        if (!tree) {
            const loading = new PopupMenu.PopupMenuItem('Loading Applications…');
            loading.setSensitive(false);
            menu.addMenuItem(loading);
            this._refreshAppsCache(() => {
                if (menu.isOpen)
                    this._rebuildApplicationsMenu(menu, monHeight);
            });
            return;
        }

        const subMaxH = Math.max(240, Math.floor(monHeight * 0.65));
        for (const cat of tree.categories ?? []) {
            const catItem = new PopupMenu.PopupSubMenuMenuItem(cat.name, true);
            catItem.icon.icon_name = cat.icon;
            catItem.icon.icon_size = 16;
            catItem.add_style_class_name('top-menubar-item');
            catItem.accessible_role = Atk.Role.MENU;
            catItem.accessible_name = cat.name;

            for (const app of cat.apps ?? []) {
                const appMi = this._makeIconMenuItem(
                    app.name,
                    app.icon,
                    'application-x-executable',
                    () => this._launchApp(app.desktop_id, ''),
                    app.comment
                );
                catItem.menu.addMenuItem(appMi);
            }
            configureMenuScrolling(catItem.menu, subMaxH);
            menu.addMenuItem(catItem);
        }
    }

    // --- Power Button (preserved from 2.0, flush right edge) ---

    _enablePowerButton() {
        const qs = Main.panel.statusArea.quickSettings;
        const sys = qs?._system;
        const item = sys?._systemItem;
        if (!item || this._powerBtn)
            return;
        this._pbSaved = {itemVisible: item.visible, sysVisible: sys.visible};
        item.visible = false;
        sys.visible = false;

        const btn = new PanelMenu.Button(0.0, 'Power', false);
        btn.add_child(new St.Icon({
            icon_name: 'system-shutdown-symbolic',
            style_class: 'system-status-icon',
        }));
        const rebuild = () => {
            btn.menu.removeAll();
            for (const orig of item.menu._getMenuItems()) {
                if (orig instanceof PopupMenu.PopupSeparatorMenuItem) {
                    btn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                    continue;
                }
                if (!orig.visible || !orig.label)
                    continue;
                const mi = new PopupMenu.PopupMenuItem(orig.label.text);
                mi.connect('activate', () => orig.activate(Clutter.get_current_event()));
                btn.menu.addMenuItem(mi);
            }
        };
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                rebuild();
        });
        rebuild();
        this._pinEdge(btn.menu, btn, 'right');
        Main.panel.addToStatusArea('top-menubar-power', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._powerBtn = btn;
    }

    _disablePowerButton() {
        if (!this._powerBtn)
            return;
        this._powerBtn.destroy();
        this._powerBtn = null;
        const sys = Main.panel.statusArea.quickSettings?._system;
        if (sys && this._pbSaved) {
            sys._systemItem.visible = this._pbSaved.itemVisible;
            sys.visible = this._pbSaved.sysVisible;
        }
        this._pbSaved = null;
    }

    // --- Focused GTK App Menus (org.gtk.Menus / org.gtk.Actions) ---

    _target(win) {
        if (!win)
            return null;
        const bus = win.get_gtk_unique_bus_name?.() || win.get_gtk_application_id?.();
        const menubarPath = win.get_gtk_menubar_object_path?.();
        if (!bus || !menubarPath)
            return null;
        return {
            bus,
            menubarPath,
            appPath: win.get_gtk_application_object_path?.() || null,
            winPath: win.get_gtk_window_object_path?.() || null,
        };
    }

    _sync() {
        const t = this._target(global.display.focus_window);
        const key = t ? [t.bus, t.menubarPath, t.appPath, t.winPath].join('|') : null;
        if (key === this._key)
            return;
        this._clear();
        this._key = key;
        if (!t)
            return;

        const conn = Gio.DBus.session;
        this._menu = Gio.DBusMenuModel.get(conn, t.bus, t.menubarPath);
        this._groups = {
            app: t.appPath ? Gio.DBusActionGroup.get(conn, t.bus, t.appPath) : null,
            win: t.winPath ? Gio.DBusActionGroup.get(conn, t.bus, t.winPath) : null,
        };
        this._watch(this._menu, 'items-changed', () => this._queueRender());
        for (const g of Object.values(this._groups)) {
            if (!g)
                continue;
            for (const sig of ['action-added', 'action-removed', 'action-enabled-changed', 'action-state-changed'])
                this._watch(g, sig, () => this._queueRender());
            g.list_actions();
        }
        this._menu.get_n_items();
        this._render();
    }

    _watch(obj, signal, cb) {
        this._handlers.push([obj, obj.connect(signal, cb)]);
    }

    _clear() {
        if (this._renderId) {
            GLib.source_remove(this._renderId);
            this._renderId = 0;
        }
        for (const [obj, id] of this._handlers)
            obj.disconnect(id);
        this._handlers = [];
        this._destroyButtons();
        this._menu = null;
        this._groups = null;
        this._key = null;
    }

    _destroyButtons() {
        for (const [obj, id] of this._subHandlers ?? [])
            obj.disconnect(id);
        this._subHandlers = [];
        for (const b of this._buttons) {
            Main.panel.menuManager.removeMenu(b.menu);
            b.destroy();
        }
        this._buttons = [];
    }

    _queueRender() {
        if (this._renderId)
            return;
        this._renderId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._renderId = 0;
            if (!this._buttons.some(b => b.menu.isOpen))
                this._render();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resolve(action) {
        if (!action || !this._groups)
            return null;
        const dot = action.indexOf('.');
        if (dot < 0)
            return null;
        const group = this._groups[action.slice(0, dot)];
        const name = action.slice(dot + 1);
        return group && group.has_action(name) ? {group, name} : null;
    }

    _render() {
        if (!this._menu || !this._appMenusBox)
            return;
        this._destroyButtons();
        const n = this._menu.get_n_items();
        for (let i = 0; i < n; i++) {
            const sub = this._menu.get_item_link(i, 'submenu');
            if (!sub)
                continue;
            const label = stripMnemonic(attr(this._menu, i, 'label', 's')?.unpack());
            const button = new PanelMenu.Button(0.0, label, false);
            button.accessible_role = Atk.Role.MENU;
            button.accessible_name = label;
            button.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            this._subHandlers.push([sub, sub.connect('items-changed', () => this._queueRender())]);
            this._alignUnderButton(button.menu, button);
            this._fill(button.menu, sub);
            button.menu.connect('open-state-changed', (_menu, open) => {
                if (open) {
                    const mon = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
                    configureMenuScrolling(button.menu, Math.max(300, Math.floor(mon.height * 0.82)));
                    this._fill(button.menu, sub);
                }
            });
            this._appMenusBox.add_child(button.container);
            Main.panel.menuManager.addMenu(button.menu);
            this._buttons.push(button);
        }
    }

    _fill(menu, model) {
        menu.removeAll();
        this._fillSection(menu, model, true);
    }

    _fillSection(menu, model, first) {
        const n = model.get_n_items();
        let addedAny = false;
        for (let i = 0; i < n; i++) {
            const section = model.get_item_link(i, 'section');
            if (section) {
                if (!first || addedAny)
                    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
                this._fillSection(menu, section, true);
                addedAny = true;
                continue;
            }
            const label = stripMnemonic(attr(model, i, 'label', 's')?.unpack());
            const sub = model.get_item_link(i, 'submenu');
            if (sub) {
                const item = new PopupMenu.PopupSubMenuMenuItem(label);
                item.accessible_role = Atk.Role.MENU;
                item.accessible_name = label;
                this._fillSection(item.menu, sub, true);
                configureMenuScrolling(item.menu, 420);
                menu.addMenuItem(item);
                addedAny = true;
                continue;
            }
            const action = attr(model, i, 'action', 's')?.unpack();
            const target = attr(model, i, 'target');
            const item = new PopupMenu.PopupMenuItem(label);
            item.accessible_role = Atk.Role.MENU_ITEM;
            item.accessible_name = label;
            const r = this._resolve(action);
            if (!r) {
                item.setSensitive(false);
            } else {
                item.setSensitive(r.group.get_action_enabled(r.name));
                const state = r.group.get_action_state(r.name);
                if (state && target)
                    item.setOrnament(state.equal(target) ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
                else if (state && state.get_type_string() === 'b')
                    item.setOrnament(state.get_boolean() ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
                item.connect('activate', () => {
                    const ptype = r.group.get_action_parameter_type(r.name);
                    r.group.activate_action(r.name, ptype ? target : null);
                });
            }
            menu.addMenuItem(item);
            addedAny = true;
        }
    }
}

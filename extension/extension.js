// Top Panel Menubar: docks any GTK app's exported menubar (org.gtk.Menus +
// org.gtk.Actions) into the GNOME Shell top panel. Not app-specific.
// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const BUS_NAME = 'com.webaugur.TopMenubar';

function stripMnemonic(label) {
    return (label ?? '').replace(/__/g, '\u0000').replace(/_/g, '').replace(/\u0000/g, '_');
}

function attr(model, index, name, type = null) {
    const v = model.get_item_attribute_value(index, name, type ? new GLib.VariantType(type) : null);
    return v ? v : null;
}

export default class TopMenubarExtension extends Extension {
    enable() {
        this._handlers = [];      // [object, id] pairs that belong to the current target
        this._buttons = [];
        this._key = null;
        this._renderId = 0;
        this._box = new St.BoxLayout({style_class: 'top-menubar-box', y_align: Clutter.ActorAlign.FILL});
        Main.panel._leftBox.insert_child_at_index(this._box, 1);

        this._nameId = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null, null);

        this._focusId = global.display.connect('notify::focus-window', () => this._sync());
        this._sync();
    }

    disable() {
        if (this._focusId) {
            global.display.disconnect(this._focusId);
            this._focusId = 0;
        }
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        this._clear();
        this._box?.destroy();
        this._box = null;
    }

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
            g.list_actions(); // kicks off the async org.gtk.Actions.DescribeAll
        }
        this._menu.get_n_items(); // kicks off the org.gtk.Menus.Start subscription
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
        for (const b of this._buttons)
            b.destroy();
        this._buttons = [];
    }

    _queueRender() {
        if (this._renderId)
            return;
        this._renderId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._renderId = 0;
            // Do not tear down a menu while the user has it open.
            if (!this._buttons.some(b => b.menu.isOpen))
                this._render();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Resolve "app.foo" / "win.foo" (GTK's two exported prefixes) to a group.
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
        if (!this._menu || !this._box)
            return;
        this._destroyButtons();
        const n = this._menu.get_n_items();
        for (let i = 0; i < n; i++) {
            const sub = this._menu.get_item_link(i, 'submenu');
            if (!sub)
                continue;
            const label = stripMnemonic(attr(this._menu, i, 'label', 's')?.unpack());
            const button = new PanelMenu.Button(0.0, label, false);
            button.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            this._subHandlers.push([sub, sub.connect('items-changed', () => this._queueRender())]);
            this._fill(button.menu, sub);
            button.menu.connect('open-state-changed', (menu, open) => {
                if (open)
                    this._fill(button.menu, sub);
            });
            this._box.add_child(button.container);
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
                this._fillSection(item.menu, sub, true);
                menu.addMenuItem(item);
                addedAny = true;
                continue;
            }
            const action = attr(model, i, 'action', 's')?.unpack();
            const target = attr(model, i, 'target');
            const item = new PopupMenu.PopupMenuItem(label);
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
                    // Stateless or boolean-toggle actions take no parameter; radio items pass their target.
                    r.group.activate_action(r.name, ptype ? target : null);
                });
            }
            menu.addMenuItem(item);
            addedAny = true;
        }
    }
}

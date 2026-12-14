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
    // Login: replace GNOME's zoom-out/zoom-in startup animation (overview or
    // 0.75 scale) with a plain in-place cross-fade onto the desktop.
    _enableFadeLogin() {
        const lm = Main.layoutManager;
        if (!lm._startingUp)
            return;
        lm._startInOverview = false;
        lm.uiGroup.scale_x = lm.uiGroup.scale_y = 1;
        lm.uiGroup.opacity = 0;
        lm._startupAnimationSession = async function () {
            this.uiGroup.scale_x = this.uiGroup.scale_y = 1;
            await this.uiGroup.easeAsync({
                opacity: 255,
                duration: 400,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            }).catch(() => {});
        };
    }

    enable() {
        this._enableFadeLogin();
        this._enablePowerButton();
        this._handlers = [];      // [object, id] pairs that belong to the current target
        this._buttons = [];
        this._key = null;
        this._renderId = 0;
        this._box = new St.BoxLayout({style_class: 'top-menubar-box', y_align: Clutter.ActorAlign.FILL});
        // Append at the end of the left box so Apps/Places stay at the far left.
        Main.panel._leftBox.add_child(this._box);

        // Interim (until the unified menubar, ammonite#16): style the stock
        // apps-menu/places-menu buttons like ours and label Places "Favorites".
        this._adopted = new Map();
        this._adopt();
        // Interim: move the clock from the center to the left edge of the right box.
        const clock = Main.panel.statusArea.dateMenu?.container;
        if (clock && clock.get_parent() === Main.panel._centerBox) {
            Main.panel._centerBox.remove_child(clock);
            Main.panel._rightBox.insert_child_at_index(clock, 0);
            this._clockMoved = true;
        }
        this._extStateId = Main.extensionManager.connect('extension-state-changed', () => this._adopt());

        this._nameId = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null, null);

        this._focusId = global.display.connect('notify::focus-window', () => this._sync());
        this._sync();
    }

    _adopt() {
        const findLabel = actor => {
            if (actor instanceof St.Label)
                return actor;
            for (const c of actor.get_children()) {
                const l = findLabel(c);
                if (l)
                    return l;
            }
            return null;
        };
        for (const [id, text] of [['apps-menu', null], ['places-menu', 'Favorites']]) {
            const button = Main.panel.statusArea[id];
            if (!button || this._adopted.get(id)?.button === button)
                continue;
            button.add_style_class_name('top-menubar-adopted');
            const label = findLabel(button);
            const entry = {button, label, orig: label?.text};
            if (label && text)
                label.text = text;
            this._adopted.set(id, entry);
        }
    }

    _unadopt() {
        for (const {button, label, orig} of this._adopted?.values() ?? []) {
            try {
                button.remove_style_class_name('top-menubar-adopted');
                if (label && orig !== undefined)
                    label.text = orig;
            } catch (e) {}
        }
        this._adopted = null;
    }


    // Move the quick settings system buttons (screenshot, settings, lock,
    // power) out of the top row into a vertical column on the right edge.
    _enableSysColumn() {
        const qs = Main.panel.statusArea.quickSettings;
        const item = qs?._system?._systemItem;
        const menu = qs?.menu;
        if (!item || !menu?._grid || this._sysCol)
            return;
        const grid = menu._grid;
        const box = menu.box;
        this._sysSaved = {
            sibling: item.get_next_sibling(),
            xExpand: item.x_expand,
            yAlign: item.y_align,
        };
        grid.remove_child(item);
        item.child.vertical = true;
        item.x_expand = false;
        item.y_align = Clutter.ActorAlign.START;
        item.add_style_class_name('top-menubar-sys-column');

        const index = box.get_children().indexOf(grid);
        const row = new St.BoxLayout({style_class: 'top-menubar-qs-row', x_expand: true});
        box.remove_child(grid);
        grid.x_expand = true;
        row.add_child(grid);
        row.add_child(item);
        box.insert_child_at_index(row, index);
        this._sysCol = row;
        this._enablePowerFlyout(item, menu);
    }

    // The power submenu normally drops down inside the toggle grid under the
    // top row. Lift it out of the grid's overlay and fly it out to the left of
    // the button column, top-aligned with the power button.
    _enablePowerFlyout(item, menu) {
        const shut = item.menu;
        if (!shut?.actor)
            return;
        const a = shut.actor;
        const btn = shut.sourceActor;
        const saved = {
            parent: a.get_parent(),
            constraints: a.get_constraints(),
            xAlign: a.x_align,
            yAlign: a.y_align,
        };
        a.clear_constraints();
        saved.parent.remove_child(a);
        menu.actor.add_child(a);
        a.x_align = Clutter.ActorAlign.START;
        a.y_align = Clutter.ActorAlign.START;
        a.add_style_class_name('top-menubar-power-flyout');

        const place = () => {
            if (!a.has_allocation() || !item.has_allocation())
                return;
            const [px, py] = a.get_parent().get_transformed_position();
            const ab = a.get_allocation_box();
            const [cx] = item.get_transformed_position();
            const [, by] = btn.get_transformed_position();
            a.translation_x = Math.round(cx - (px + ab.x1 + ab.get_width()));
            a.translation_y = Math.round(by - (py + ab.y1));
        };
        const ids = [
            [a, a.connect('notify::allocation', place)],
            [shut, shut.connect('open-state-changed', (m, open) => {
                if (!open)
                    return;
                place();
                a.set_pivot_point(1, 0);
                a.scale_x = 0;
                a.ease({scale_x: 1, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            })],
        ];
        this._powerFlyout = {a, saved, ids, menu};
    }

    _disablePowerFlyout() {
        const f = this._powerFlyout;
        if (!f)
            return;
        for (const [obj, id] of f.ids)
            obj.disconnect(id);
        const a = f.a;
        a.remove_all_transitions();
        a.scale_x = 1;
        a.translation_x = 0;
        a.translation_y = 0;
        a.remove_style_class_name('top-menubar-power-flyout');
        a.get_parent()?.remove_child(a);
        f.saved.parent.add_child(a);
        a.x_align = f.saved.xAlign;
        a.y_align = f.saved.yAlign;
        for (const c of f.saved.constraints)
            a.add_constraint(c);
        this._powerFlyout = null;
    }

    _disableSysColumn() {
        const row = this._sysCol;
        if (!row)
            return;
        this._disablePowerFlyout();
        const qs = Main.panel.statusArea.quickSettings;
        const item = qs._system._systemItem;
        const menu = qs.menu;
        const grid = menu._grid;
        const box = menu.box;
        const index = box.get_children().indexOf(row);
        row.remove_child(grid);
        row.remove_child(item);
        box.remove_child(row);
        box.insert_child_at_index(grid, index);
        row.destroy();
        item.remove_style_class_name('top-menubar-sys-column');
        item.child.vertical = false;
        item.x_expand = this._sysSaved.xExpand;
        item.y_align = this._sysSaved.yAlign;
        const sib = this._sysSaved.sibling;
        if (sib && sib.get_parent() === grid)
            grid.insert_child_below(item, sib);
        else
            grid.insert_child_at_index(item, 1);
        menu._grid.layout_manager.child_set_property(grid, item, 'column-span', 2);
        this._sysCol = null;
        this._sysSaved = null;
    }


    // Remove the system buttons row from quick settings and replace the
    // panel's power indicator icon with a real power button whose menu
    // mirrors the stock power submenu (same translated labels and actions).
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
        btn.menu.connect('open-state-changed', (m, open) => {
            if (open)
                rebuild();
        });
        rebuild();
        // Pin the menu's right edge to the monitor's right edge (zero gap),
        // whatever inset the boxpointer/theme leaves.
        btn.menu.actor.add_style_class_name('top-menubar-power-menu');
        const bp = btn.menu._boxPointer;
        if (bp) {
            const pin = () => {
                if (!btn.menu.isOpen || !bp.has_allocation())
                    return;
                const mon = Main.layoutManager.findMonitorForActor(btn) ?? Main.layoutManager.primaryMonitor;
                // Measure the visible menu (bp.bin child), not the boxpointer
                // frame, and use the floor so no wallpaper pixel shows.
                const target = btn.menu.box ?? bp.bin;
                const [x] = target.get_transformed_position();
                const [w] = target.get_transformed_size();
                const dx = Math.ceil(mon.x + mon.width - (x + w));
                if (dx !== 0)
                    bp.translation_x += dx;
            };
            bp.connect('notify::allocation', pin);
            btn.menu.connect('open-state-changed', (m, open) => {
                if (open)
                    pin();
            });
        }
        Main.panel.addToStatusArea('top-menubar-power', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._powerBtn = btn;
    }

    _disablePowerButton() {
        if (!this._powerBtn)
            return;
        this._powerBtn.destroy();
        this._powerBtn = null;
        const sys = Main.panel.statusArea.quickSettings._system;
        sys._systemItem.visible = this._pbSaved.itemVisible;
        sys.visible = this._pbSaved.sysVisible;
        this._pbSaved = null;
    }

    disable() {
        this._disablePowerButton();
        if (this._extStateId) {
            Main.extensionManager.disconnect(this._extStateId);
            this._extStateId = 0;
        }
        this._unadopt();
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

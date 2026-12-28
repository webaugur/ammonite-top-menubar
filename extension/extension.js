// Ammonite Top Menubar: unified GNOME Shell 50 top panel menubar with
// Ammonite Favorites (0px left), Applications, focused GTK app menus,
// shell Go/Places absorption, wheel-scrollable menus, and accessibility tree.
// SPDX-License-Identifier: GPL-3.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import * as ShellMountOperation from 'resource:///org/gnome/shell/ui/shellMountOperation.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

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


// ---------------------------------------------------------------------------
// 2.2-2: classic cascading flyout submenus (hover to open, expand to the right)
//
// GNOME's PopupSubMenuMenuItem expands inline inside the parent menu, which
// pushed the rows below it into a tiny sliver (David, t792u). FlyoutSubMenuItem
// looks like a submenu row (icon, label, right chevron) but shows its children
// in a floating panel beside the parent menu.
//
// The floating panel is a child of the top-level menu's BoxPointer, not of
// Main.uiGroup: the panel menu manager holds a modal grab on the BoxPointer and
// treats button presses outside it as "clicked outside, close". A descendant
// receives pointer events normally and counts as inside. BoxPointer renders
// itself offscreen (which clips to its allocation), so offscreen redirect is
// disabled on menus that own flyouts.
// ---------------------------------------------------------------------------

const FLYOUT_OPEN_DELAY_MS = 80;      // first flyout in a menu
const FLYOUT_SWITCH_DELAY_MS = 60;    // sibling submenu row while another flyout is open
const FLYOUT_AIM_DELAY_MS = 300;      // pointer is heading into the open flyout
const FLYOUT_CLOSE_GRACE_MS = 260;    // pointer left the row / flyout
const FLYOUT_SIBLING_GRACE_MS = 220;  // pointer settled on a plain sibling row
const FLYOUT_OVERLAP_PX = 2;
const FLYOUT_ROW_ALIGN_PX = 4;

function stageRect(actor) {
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return {x1: x, y1: y, x2: x + w, y2: y + h, w, h};
}

function rectContains(r, x, y) {
    return r && x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2;
}

function sign(px, py, ax, ay, bx, by) {
    return (px - bx) * (ay - by) - (ax - bx) * (py - by);
}

function pointInTriangle(px, py, a, b, c) {
    const d1 = sign(px, py, a[0], a[1], b[0], b[1]);
    const d2 = sign(px, py, b[0], b[1], c[0], c[1]);
    const d3 = sign(px, py, c[0], c[1], a[0], a[1]);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNeg && hasPos);
}

class FlyoutMenu extends PopupMenu.PopupMenuBase {
    constructor(ownerItem) {
        super(ownerItem, 'popup-menu-content');
        this.ownerItem = ownerItem;
        this.actor = new St.BoxLayout({
            style_class: 'popup-menu top-menubar-flyout',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            visible: false,
        });
        this.actor._delegate = this;
        this.scrollView = new St.ScrollView({
            style_class: 'top-menubar-scroll top-menubar-flyout-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            child: this.box,
        });
        this.actor.add_child(this.scrollView);
        this.box.style_class = 'popup-menu-content top-menubar-flyout-content';
        attachWheelScroll(this.scrollView);
        this._childFlyout = null;   // open FlyoutSubMenuItem inside this flyout
        this._host = null;          // top-level BoxPointer holding the actor
        this.side = 'right';
        this.actor.connect('destroy', () => {
            this._destroyed = true;
        });
        // Arrow Left closes this flyout and returns focus to its parent row.
        this.actor.connect('key-press-event', (_a, event) => {
            const sym = event.get_key_symbol();
            const rtl = this.actor.get_text_direction() === Clutter.TextDirection.RTL;
            const backKey = rtl ? Clutter.KEY_Right : Clutter.KEY_Left;
            if (this.isOpen && sym === backKey) {
                const owner = this.ownerItem;
                owner.closeFlyout();
                owner.actor.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    get isFlyoutMenu() {
        return true;
    }

    open(_animate) {
        if (this.isOpen || this.isEmpty())
            return;
        this.isOpen = true;
        this.emit('open-state-changed', true);
    }

    close(_animate) {
        if (this._childFlyout) {
            const c = this._childFlyout;
            this._childFlyout = null;
            c.closeFlyout();
        }
        if (!this.isOpen)
            return;
        this.isOpen = false;
        if (this._activeMenuItem)
            this._activeMenuItem.active = false;
        this.actor?.hide();
        this.emit('open-state-changed', false);
    }

    destroy() {
        if (this._destroyed)
            return;
        super.destroy();
    }
}

const FlyoutSubMenuItem = GObject.registerClass(
class FlyoutSubMenuItem extends PopupMenu.PopupBaseMenuItem {
    _init(text, wantIcon = false) {
        super._init();
        this.add_style_class_name('popup-submenu-menu-item');
        this.add_style_class_name('top-menubar-flyout-parent');

        if (wantIcon) {
            this.icon = new St.Icon({style_class: 'popup-menu-icon'});
            this.add_child(this.icon);
        }
        this.label = new St.Label({
            text,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label);
        this.label_actor = this.label;

        const expander = new St.Bin({
            style_class: 'popup-menu-item-expander',
            x_expand: true,
        });
        this.add_child(expander);
        this._triangle = new St.Icon({
            style_class: 'popup-menu-arrow',
            icon_name: 'pan-end-symbolic',
            accessible_role: Atk.Role.ARROW,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._triangle);
        this.add_accessible_state(Atk.StateType.EXPANDABLE);

        this.menu = new FlyoutMenu(this);
        this.isFlyoutItem = true;
        this._openTimer = 0;
        this._closeTimer = 0;

        this.connect('notify::hover', () => this._onHoverChanged());
        this.menu.actor.connect('notify::hover', () => this._onFlyoutHoverChanged());
        this.connect('notify::active', () => {
            if (this.menu.isOpen && !this.active)
                this.add_style_pseudo_class('selected');
        });
        this.connect('destroy', () => this._onDestroy());
    }

    get isOpen() {
        return this.menu.isOpen;
    }

    _setParent(parent) {
        super._setParent(parent);
        this.menu._setParent(parent);
        // Keep the (hidden) flyout actor in the stage so theme lookups on it
        // never warn "not in the stage"; it is re-parented to the top menu on open.
        try {
            const top = parent?._getTopMenu?.();
            const host = top?.actor;
            if (host && !this.menu.actor.get_parent()) {
                host.add_child(this.menu.actor);
                // Lay out the hidden actor once so Clutter does not warn
                // "needs an allocation" before it is first shown.
                const [, pw] = this.menu.actor.get_preferred_width(-1);
                const [, ph] = this.menu.actor.get_preferred_height(pw);
                const box = new Clutter.ActorBox();
                box.x1 = 0;
                box.y1 = 0;
                box.x2 = Math.max(1, Math.round(pw));
                box.y2 = Math.max(1, Math.round(ph));
                this.menu.actor.allocate(box);
            }
        } catch (_e) {}
    }

    _container() {
        return this._parent;
    }

    _topMenu() {
        return this._parent ? this._parent._getTopMenu() : null;
    }

    _controller() {
        return this._topMenu()?._tmFlyouts ?? null;
    }

    // --- hover ---

    _onHoverChanged() {
        const ctl = this._controller();
        if (!ctl)
            return;
        if (this.hover) {
            this._cancelClose();
            this.scheduleOpenFromHover();
        } else {
            this._cancelOpen();
            if (this.menu.isOpen)
                this._scheduleClose(FLYOUT_CLOSE_GRACE_MS);
        }
    }

    _onFlyoutHoverChanged() {
        if (this.menu.actor.hover) {
            this._cancelClose();
        } else if (this.menu.isOpen) {
            this._scheduleClose(FLYOUT_CLOSE_GRACE_MS);
        }
    }

    _cancelOpen() {
        if (this._openTimer) {
            GLib.source_remove(this._openTimer);
            this._openTimer = 0;
        }
    }

    _cancelClose() {
        if (this._closeTimer) {
            GLib.source_remove(this._closeTimer);
            this._closeTimer = 0;
        }
        // hovering a child flyout keeps this one open too
        const parentMenu = this._container();
        if (parentMenu?.isFlyoutMenu)
            parentMenu.ownerItem?._cancelClose();
    }

    // Hover entered this submenu row. Open after a short delay; if a sibling
    // flyout is open and the pointer is heading into it (diagonal aim), keep
    // waiting until the pointer stops or leaves this row.
    scheduleOpenFromHover() {
        if (this.menu.isOpen || !this.sensitive)
            return;
        this._cancelOpen();
        const container = this._container();
        const siblingOpen = () => {
            const o = container?._tmOpenFlyout;
            return o && o !== this && o.menu.isOpen ? o : null;
        };
        const initial = siblingOpen() ? FLYOUT_SWITCH_DELAY_MS : FLYOUT_OPEN_DELAY_MS;
        this._hoverSince = GLib.get_monotonic_time() / 1000;
        this._openTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, initial, () => {
            this._openTimer = 0;
            if (!this.hover)
                return GLib.SOURCE_REMOVE;
            const sib = siblingOpen();
            const ctl = this._controller();
            if (!sib || !ctl || !ctl.pointerAimingAt(sib.menu) || ctl.pointerStopped()) {
                this.openFlyout(false);
                return GLib.SOURCE_REMOVE;
            }
            this._openTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                if (!this.hover) {
                    this._openTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const s2 = siblingOpen();
                if (!s2 || !ctl.pointerAimingAt(s2.menu) || ctl.pointerStopped()) {
                    this._openTimer = 0;
                    this.openFlyout(false);
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleClose(delay) {
        this._cancelCloseTimerOnly();
        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._closeTimer = 0;
            if (!this.menu.isOpen)
                return GLib.SOURCE_REMOVE;
            if (this._pointerInsideChain())
                return GLib.SOURCE_REMOVE;
            this.closeFlyout();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelCloseTimerOnly() {
        if (this._closeTimer) {
            GLib.source_remove(this._closeTimer);
            this._closeTimer = 0;
        }
    }

    // Pointer is over this row, this flyout, or any descendant flyout.
    _pointerInsideChain() {
        if (this.hover)
            return true;
        let m = this.menu;
        while (m) {
            if (m.actor.hover)
                return true;
            const c = m._childFlyout;
            m = c ? c.menu : null;
        }
        // Fallback: geometry check (hover flags can lag synthetic motion).
        const [px, py] = global.get_pointer();
        if (this.mapped && rectContains(stageRect(this), px, py))
            return true;
        m = this.menu;
        while (m) {
            if (m.actor.visible && rectContains(stageRect(m.actor), px, py))
                return true;
            const c = m._childFlyout;
            m = c ? c.menu : null;
        }
        return false;
    }

    siblingHovered() {
        if (!this.menu.isOpen)
            return;
        this._cancelCloseTimerOnly();
        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FLYOUT_SIBLING_GRACE_MS, () => {
            if (!this.menu.isOpen) {
                this._closeTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            const ctl = this._controller();
            // Keep waiting while the pointer is heading into this flyout.
            if (ctl && ctl.pointerAimingAt(this.menu) && !ctl.pointerStopped() &&
                !this._pointerInsideChain())
                return GLib.SOURCE_CONTINUE;
            this._closeTimer = 0;
            if (!this._pointerInsideChain())
                this.closeFlyout();
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- open / close ---

    openFlyout(focusFirst = false) {
        this._cancelOpen();
        this._cancelCloseTimerOnly();
        const container = this._container();
        const top = this._topMenu();
        if (!container || !top)
            return;
        const ctl = top._tmFlyouts;
        ctl?.prepareTopMenu(top);
        ctl?.startTracking();

        if (container._tmOpenFlyout && container._tmOpenFlyout !== this)
            container._tmOpenFlyout.closeFlyout();
        container._tmOpenFlyout = this;
        if (container.isFlyoutMenu)
            container._childFlyout = this;

        if (!this.menu.isOpen) {
            if (this.menu.isEmpty())
                return;
            this.menu.open();
        }
        ctl?.placeFlyout(this);
        this.add_style_pseudo_class('selected');
        this.add_style_pseudo_class('open');
        this.add_accessible_state(Atk.StateType.EXPANDED);
        if (focusFirst) {
            const first = this.menu._getMenuItems().find(i => i.reactive && i.can_focus && i.visible);
            if (first)
                first.actor.grab_key_focus();
            else
                this.menu.actor.grab_key_focus?.();
        }
    }

    closeFlyout() {
        this._cancelOpen();
        this._cancelCloseTimerOnly();
        const container = this._container();
        if (container && container._tmOpenFlyout === this)
            container._tmOpenFlyout = null;
        if (container?.isFlyoutMenu && container._childFlyout === this)
            container._childFlyout = null;
        if (this.menu.isOpen)
            this.menu.close();
        if (!this.menu._destroyed)
            this.menu.actor?.hide();
        if (this._destroyedItem)
            return;
        this.remove_style_pseudo_class('open');
        this.remove_accessible_state(Atk.StateType.EXPANDED);
        if (!this.hover && !this.has_key_focus())
            this.remove_style_pseudo_class('selected');
    }

    _onDestroy() {
        this._cancelOpen();
        this._cancelCloseTimerOnly();
        this._destroyedItem = true;
        const container = this._container();
        if (container && container._tmOpenFlyout === this)
            container._tmOpenFlyout = null;
        try {
            this.menu.destroy();
        } catch (_e) {}
    }

    activate(event) {
        // 2.2-4: a flyout row may act as a normal menu entry on click
        // (Recent Documents opens recent:/// in Ammonite Files); hovering
        // still opens its flyout.
        if (this.onActivateClick) {
            this.onActivateClick();
            this.emit('activate', event);
            return;
        }
        // Click / Enter: open immediately; never collapse an open flyout.
        if (!this.menu.isOpen)
            this.openFlyout(false);
    }

    vfunc_key_press_event(event) {
        const symbol = event.get_key_symbol();
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        const openKey = rtl ? Clutter.KEY_Left : Clutter.KEY_Right;
        const closeKey = rtl ? Clutter.KEY_Right : Clutter.KEY_Left;
        if (symbol === openKey) {
            this.openFlyout(true);
            return Clutter.EVENT_STOP;
        }
        if (symbol === closeKey && this.menu.isOpen) {
            this.closeFlyout();
            return Clutter.EVENT_STOP;
        }
        if ((symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
             symbol === Clutter.KEY_space)) {
            if (this.onActivateClick)
                this.activate(event);
            else
                this.openFlyout(true);
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_key_press_event(event);
    }
});

// Per top-level menu controller: hosts flyout actors, placement, keys.
class FlyoutController {
    constructor(topMenu) {
        this.topMenu = topMenu;
        this.host = topMenu.actor;
        this._flyouts = new Set();
        this._ids = [];
        this._hostAllocId = 0;
    }

    prepareTopMenu(top) {
        const host = top.actor;
        try {
            host.set_offscreen_redirect(Clutter.OffscreenRedirect.DISABLED ?? 0);
        } catch (_e) {}
        host.clip_to_allocation = false;
    }

    register(item) {
        this._flyouts.add(item);
    }

    unregister(item) {
        this._flyouts.delete(item);
    }

    openFlyouts() {
        return [...this._flyouts].filter(i => i.menu.isOpen);
    }

    closeAll() {
        this.stopTracking();
        for (const item of this._flyouts) {
            try {
                item.closeFlyout();
            } catch (_e) {}
        }
    }

    deepestOpen() {
        const open = this.openFlyouts();
        if (!open.length)
            return null;
        // deepest = one whose menu has no open child flyout
        return open.find(i => !i.menu._childFlyout) ?? open[open.length - 1];
    }

    // Pointer history. Stage captured-events do not reach us reliably while a
    // menu holds the modal grab, so sample global.get_pointer() on a short
    // timer while any flyout of this menu is open.
    samplePointer() {
        const [x, y] = global.get_pointer();
        const last = this._samples.length ? this._samples[this._samples.length - 1] : null;
        if (last && Math.abs(last[0] - x) < 0.5 && Math.abs(last[1] - y) < 0.5) {
            this._stillSince ??= last[2];
            return;
        }
        this._stillSince = null;
        this._samples.push([x, y, GLib.get_monotonic_time() / 1000]);
        if (this._samples.length > 12)
            this._samples.shift();
    }

    startTracking() {
        if (this._trackId)
            return;
        this._samples = [];
        this.samplePointer();
        this._trackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            this.samplePointer();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stopTracking() {
        if (this._trackId) {
            GLib.source_remove(this._trackId);
            this._trackId = 0;
        }
    }

    // Sample ~90 ms ago, so the direction reflects the recent movement.
    _referenceSample() {
        if (!this._samples.length)
            return null;
        const now = GLib.get_monotonic_time() / 1000;
        for (const smp of this._samples) {
            if (now - smp[2] <= 120)
                return smp;
        }
        return this._samples[0];
    }

    pointerStopped() {
        if (this._stillSince === null || this._stillSince === undefined)
            return false;
        return GLib.get_monotonic_time() / 1000 - this._stillSince >= 150;
    }

    pointerAimingAt(flyoutMenu) {
        this.samplePointer();
        if (!flyoutMenu.actor.visible || !this._samples.length)
            return false;
        const [cx, cy] = global.get_pointer();
        const r = stageRect(flyoutMenu.actor);
        if (!Number.isFinite(r.x1))
            return false;
        if (rectContains(r, cx, cy))
            return true;
        const ref = this._referenceSample();
        if (!ref)
            return false;
        const toRight = flyoutMenu.side !== 'left';
        // Not moving toward the flyout horizontally.
        if (toRight ? cx < ref[0] + 1 : cx > ref[0] - 1)
            return false;
        const edgeX = toRight ? r.x1 : r.x2;
        return pointInTriangle(cx, cy, [ref[0], ref[1]], [edgeX, r.y1 - 8], [edgeX, r.y2 + 8]);
    }

    placeFlyout(item) {
        const fly = item.menu;
        const host = this.host;
        const actor = fly.actor;
        if (actor.get_parent() !== host) {
            actor.get_parent()?.remove_child(actor);
            host.add_child(actor);
        }
        fly._host = host;
        host.set_child_above_sibling(actor, null);
        actor.show();

        const top = this.topMenu;
        const container = item._container();
        let parentActor;
        if (container?.isFlyoutMenu)
            parentActor = container.actor;
        else
            parentActor = top.actor;
        const parent = stageRect(parentActor);
        const row = stageRect(item);

        const mon = Main.layoutManager.findMonitorForActor(item) ?? Main.layoutManager.primaryMonitor;
        const monRight = mon.x + mon.width;
        const panelBottom = Math.max(mon.y + (Main.panel?.height ?? 0), mon.y);
        const monBottom = mon.y + mon.height;
        const availH = Math.max(120, monBottom - panelBottom - 4);

        // Natural size, unconstrained height first.
        fly.scrollView.style = null;
        fly.scrollView.set_height(-1);
        actor.set_height(-1);
        const [, natW] = actor.get_preferred_width(-1);
        const [, natH] = actor.get_preferred_height(natW);
        const h = Math.min(natH, availH);
        if (natH > availH) {
            fly.scrollView.style = 'max-height: ' + Math.max(80, availH - 2) + 'px;';
        }

        // Side: prefer the side the parent flyout opened on, else right; flip if no room.
        let preferLeft = container?.isFlyoutMenu ? container.side === 'left' : false;
        let side;
        if (!preferLeft) {
            side = (parent.x2 - FLYOUT_OVERLAP_PX + natW <= monRight) ? 'right' : 'left';
        } else {
            side = (parent.x1 + FLYOUT_OVERLAP_PX - natW >= mon.x) ? 'left' : 'right';
        }
        if (side === 'left' && parent.x1 + FLYOUT_OVERLAP_PX - natW < mon.x &&
            parent.x2 - FLYOUT_OVERLAP_PX + natW > monRight)
            side = (monRight - parent.x2) >= (parent.x1 - mon.x) ? 'right' : 'left';
        fly.side = side;

        let sx = side === 'right' ? parent.x2 - FLYOUT_OVERLAP_PX : parent.x1 + FLYOUT_OVERLAP_PX - natW;
        sx = Math.max(mon.x, Math.min(sx, monRight - natW));
        let sy = row.y1 - FLYOUT_ROW_ALIGN_PX;
        sy = Math.min(sy, monBottom - h);
        sy = Math.max(sy, panelBottom);

        const [ok, lx, ly] = host.transform_stage_point(sx, sy);
        if (ok)
            actor.set_position(Math.round(lx), Math.round(ly));
        actor.set_size(Math.round(natW), Math.round(h));
        this.allocateFlyout(actor);

        // Keep alignment if the host moves (workspace zoom / open animation).
        if (!this._hostAllocId) {
            this._hostAllocId = host.connect('notify::allocation', () => this.repositionOpen());
        }
        if (!fly._scrollLinkId) {
            const sv = container?.isFlyoutMenu ? container.scrollView : top._tmScrollView;
            const adj = sv?.vadjustment;
            if (adj) {
                fly._scrollLinkId = adj.connect('notify::value', () => {
                    if (fly.isOpen)
                        this.placeFlyout(item);
                });
                fly._scrollAdj = adj;
            }
        }
        this.register(item);
    }

    // BoxPointer.vfunc_allocate only allocates its bin and border, so extra
    // children are never allocated by layout. Allocate the flyout (and its
    // subtree) explicitly at its fixed position.
    allocateFlyout(actor) {
        try {
            const x = Math.round(actor.x);
            const y = Math.round(actor.y);
            const w = Math.round(actor.width);
            const h = Math.round(actor.height);
            if (!(w > 0 && h > 0))
                return;
            const box = new Clutter.ActorBox();
            box.x1 = x;
            box.y1 = y;
            box.x2 = x + w;
            box.y2 = y + h;
            actor.allocate(box);
        } catch (e) {
            console.warn(`top-menubar: flyout allocate failed: ${e.message}`);
        }
    }

    repositionOpen() {
        if (this._repositioning)
            return;
        this._repositioning = true;
        try {
            for (const item of this.openFlyouts()) {
                if (item.mapped)
                    this.placeFlyout(item);
            }
            for (const item of this._flyouts) {
                if (item.menu.actor.get_parent() === this.host)
                    this.allocateFlyout(item.menu.actor);
            }
        } finally {
            this._repositioning = false;
        }
    }
}

function preallocateHiddenFlyout(actor) {
    try {
        // Clutter ignores allocate() on hidden actors; show, lay out, hide.
        actor.show();
        const [, pw] = actor.get_preferred_width(-1);
        const [, ph] = actor.get_preferred_height(pw);
        const box = new Clutter.ActorBox();
        box.x1 = Math.round(actor.x);
        box.y1 = Math.round(actor.y);
        box.x2 = box.x1 + Math.max(1, Math.round(pw));
        box.y2 = box.y1 + Math.max(1, Math.round(ph));
        actor.allocate(box);
    } catch (_e) {
    } finally {
        actor.hide();
    }
}

function ensureFlyoutController(topMenu) {
    if (topMenu._tmFlyouts)
        return topMenu._tmFlyouts;
    const ctl = new FlyoutController(topMenu);
    topMenu._tmFlyouts = ctl;
    ctl.prepareTopMenu(topMenu);
    topMenu.connect('open-state-changed', (_m, open) => {
        if (!open)
            ctl.closeAll();
    });
    topMenu.connect('menu-closed', () => ctl.closeAll());
    if (!topMenu._tmCloseWrapped) {
        topMenu._tmCloseWrapped = true;
        const origClose = topMenu.close;
        topMenu.close = function (animate) {
            try {
                const ev = Clutter.get_current_event?.();
                if (ev && ev.type() === Clutter.EventType.KEY_PRESS &&
                    ev.get_key_symbol() === Clutter.KEY_Escape && this.isOpen) {
                    const deep = this._tmFlyouts?.deepestOpen();
                    if (deep) {
                        deep.closeFlyout();
                        deep.actor.grab_key_focus();
                        return;
                    }
                }
            } catch (_e) {}
            return origClose.call(this, animate);
        };
    }
    topMenu.actor.connect('destroy', () => {
        ctl.closeAll();
        ctl.stopTracking();
    });
    // Plain rows: hovering one closes the open sibling flyout after a short grace.
    return ctl;
}

function bindFlyoutSiblingHover(menu) {
    for (const item of menu._getMenuItems()) {
        if (item._tmFlyoutHoverBound || item.isFlyoutItem)
            continue;
        item._tmFlyoutHoverBound = true;
        item.connect('notify::hover', () => {
            if (!item.hover)
                return;
            const open = menu._tmOpenFlyout;
            if (open && open.menu.isOpen)
                open.siblingHovered();
        });
    }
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
        this._qsSavedVisible = null;
        this._rightButtons = [];
        this._rightBoxAddedId = 0;
        this._soundNannyScrollSig = null;
        this._volSyncing = false;
        this._volMixer = null;
        this._volMixerIds = [];
        this._volSink = null;
        this._volSinkIds = [];
        this._ifaceSettings = null;
        this._colorSettings = null;
        this._notifSettings = null;
        this._settingsSigIds = [];
        this._btCache = null;
        this._netCache = null;
        this._ppdCache = null;
        this._systemPollId = 0;
        this._flyoutKeyId = 0;

        this._initSystemSettings();
        this._syncLightDarkUi();
        this._hideQuickSettings();
        this._fixKeyboardIndicator();
        this._enableRightControls();
        this._installRightBoxFit();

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
            this._hideQuickSettings();
            this._syncAudioNannyIntegration();
            this._arrangeRightBox();
        });
        this._rightBoxAddedId = Main.panel._rightBox.connect('child-added', () => {
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (this._menubarBox) {
                    this._syncAudioNannyIntegration();
                    this._arrangeRightBox();
                }
                return GLib.SOURCE_REMOVE;
            });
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

        // Watch unmounted mountable volumes for the Ammonite menu submenu (#6)
        this._initVolumeMonitor();

        this._installFlyoutKeyHandler();

        // 2.2-10: hover-switch between top menubar menus by pointer position
        this._installMenubarHoverSwitch();

        this._focusId = global.display.connect('notify::focus-window', () => this._sync());
        this._sync();
    }

    disable() {
        if (this._cornerClickId) {
            global.stage.disconnect(this._cornerClickId);
            this._cornerClickId = 0;
        }
        this._removeFlyoutKeyHandler();
        this._removeMenubarHoverSwitch();
        this._closeAllFlyouts();
        this._restorePins();
        this._setAbsorbing(false);
        this._teardownVolumeMonitor();
        this._teardownDaemon();
        if (this._rightBoxAddedId) {
            try {
                Main.panel._rightBox.disconnect(this._rightBoxAddedId);
            } catch (_e) {}
            this._rightBoxAddedId = 0;
        }
        this._uninstallRightBoxFit();
        this._disableRightControls();
        this._teardownSystemSettings();
        Main.uiGroup.remove_style_class_name('ammonite-light-mode');
        this._restoreQuickSettings();
        this._restoreKeyboardIndicator();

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

    // --- 2.2-2 cascading flyouts: keyboard + cleanup ---

    _topMenus() {
        const menus = [];
        if (this._favBtn)
            menus.push(this._favBtn.menu);
        if (this._appsBtn)
            menus.push(this._appsBtn.menu);
        for (const b of this._buttons ?? [])
            menus.push(b.menu);
        return menus;
    }

    _closeAllFlyouts() {
        for (const m of this._topMenus())
            m._tmFlyouts?.closeAll();
    }

    _deepestOpenFlyout() {
        for (const m of this._topMenus()) {
            const ctl = m._tmFlyouts;
            if (!m.isOpen || !ctl)
                continue;
            const d = ctl.deepestOpen();
            if (d)
                return d;
        }
        return null;
    }

    _installFlyoutKeyHandler() {
        if (this._flyoutKeyId)
            return;
        // Capture phase on the stage runs before the panel menu manager's
        // captured-event on the grabbed menu, so Escape/Left can close just the
        // innermost flyout instead of the whole menu.
        this._flyoutKeyId = global.stage.connect('captured-event', (_a, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const sym = event.get_key_symbol();
            const deep = this._deepestOpenFlyout();
            if (!deep)
                return Clutter.EVENT_PROPAGATE;
            const rtl = deep.get_text_direction() === Clutter.TextDirection.RTL;
            const backKey = rtl ? Clutter.KEY_Right : Clutter.KEY_Left;
            if (sym === Clutter.KEY_Escape || sym === backKey) {
                if (sym === backKey) {
                    const focus = global.stage.get_key_focus();
                    const inFlyout = focus && deep.menu.actor.contains(focus);
                    if (!inFlyout && focus !== deep)
                        return Clutter.EVENT_PROPAGATE;
                }
                deep.closeFlyout();
                deep.actor.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // --- 2.2-10: instant hover switching between top menubar menus ---
    // GNOME Shell switches menus on hover only from an ENTER crossing event on
    // the panel button (PopupMenuManager._onCapturedEvent). The Ammonite menu
    // hosts its flyout actors (Mountable Volumes, Recent Documents) inside its
    // own BoxPointer with clip_to_allocation = false. While the pointer travels
    // from the Ammonite button to Applications, the crossing into the
    // Applications button can be swallowed by those extra reactive children, so
    // the button shows its hover highlight but no ENTER reaches the menu
    // manager and the Ammonite menu stays open until a later crossing.
    // Switching by pointer position on every pointer motion/crossing does not
    // depend on that ENTER, so the menu under the pointer opens immediately.
    _menubarButtons() {
        const buttons = [];
        if (this._favBtn)
            buttons.push(this._favBtn);
        if (this._appsBtn)
            buttons.push(this._appsBtn);
        for (const b of this._buttons ?? [])
            buttons.push(b);
        return buttons;
    }

    _switchMenubarMenuUnderPointer() {
        if (this._switchingMenubar)
            return;
        // Never open/close menus while a pointer button is held: the press owns
        // an implicit grab, and changing the modal menu grab while it is being
        // cancelled makes mutter's cleanup_implicit_grab() run on a sprite whose
        // implicit_grab_actor is already NULL (SIGSEGV in clutter_stage_grab).
        const [, , mods] = global.get_pointer();
        if (mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
                    Clutter.ModifierType.BUTTON3_MASK))
            return;
        const buttons = [];
        for (const b of this._menubarButtons()) {
            try {
                if (b.menu)
                    buttons.push(b);
            } catch (_e) {
                // disposed panel button (app menus are rebuilt)
            }
        }
        let openBtn = null;
        for (const b of buttons) {
            try {
                if (b.menu.isOpen) {
                    openBtn = b;
                    break;
                }
            } catch (_e) {}
        }
        if (!openBtn)
            return;
        const [px, py] = global.get_pointer();
        for (const b of buttons) {
            if (b === openBtn)
                continue;
            try {
                if (!b.mapped || b.menu.isOpen)
                    continue;
                // Half-open rectangle: adjacent buttons share an edge pixel, and an
                // inclusive test made that pixel belong to both, so the two menus
                // flipped back and forth while the pointer sat on the boundary.
                const r = stageRect(b);
                if (!(r && px >= r.x1 && px < r.x2 && py >= r.y1 && py < r.y2))
                    continue;
                this._switchingMenubar = true;
                try {
                    openBtn.menu._tmFlyouts?.closeAll();
                    b.menu.open();
                } finally {
                    this._switchingMenubar = false;
                }
            } catch (_e) {}
            return;
        }
    }

    // Run the switch after the current event has been fully delivered, never
    // from inside captured-event while mutter is activating/cancelling grabs.
    _queueMenubarHoverSwitch() {
        if (this._menubarHoverIdle || !this._menubarHoverSwitchId)
            return;
        this._menubarHoverIdle = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._menubarHoverIdle = 0;
            if (this._menubarHoverSwitchId) {
                try {
                    this._switchMenubarMenuUnderPointer();
                } catch (_e) {}
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _installMenubarHoverSwitch() {
        if (this._menubarHoverSwitchId)
            return;
        this._switchingMenubar = false;
        this._menubarHoverIdle = 0;
        // Stage captured-events do not reach listeners reliably while a menu
        // holds the modal grab, so listen on each top-level menu actor too
        // (flyout actors are children of it, so their events pass there).
        this._menubarHoverSwitchId = global.stage.connect('captured-event', this._onMenubarPointerEvent.bind(this));
        this._menubarHoverActors = [];
        this._bindMenubarMenuActors();
    }

    _onMenubarPointerEvent(_actor, event) {
        const t = event.type();
        if (t === Clutter.EventType.MOTION || t === Clutter.EventType.ENTER ||
            t === Clutter.EventType.LEAVE) {
            try {
                this._queueMenubarHoverSwitch();
            } catch (_e) {}
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _bindMenubarMenuActors() {
        for (const b of this._menubarButtons()) {
            const actor = b.menu?.actor;
            if (!actor || actor._tmHoverSwitchBound)
                continue;
            try {
                const id = actor.connect('captured-event', this._onMenubarPointerEvent.bind(this));
                actor._tmHoverSwitchBound = true;
                this._menubarHoverActors.push([actor, id]);
                actor.connect('destroy', () => {
                    actor._tmHoverSwitchBound = false;
                });
            } catch (_e) {
                // menu actor already disposed (app menu buttons are rebuilt)
                actor._tmHoverSwitchBound = true;
            }
        }
    }

    _removeMenubarHoverSwitch() {
        if (this._menubarHoverSwitchId) {
            try {
                global.stage.disconnect(this._menubarHoverSwitchId);
            } catch (_e) {}
            this._menubarHoverSwitchId = 0;
        }
        if (this._menubarHoverIdle) {
            try {
                GLib.source_remove(this._menubarHoverIdle);
            } catch (_e) {}
            this._menubarHoverIdle = 0;
        }
        for (const [actor, id] of this._menubarHoverActors ?? []) {
            try {
                actor.disconnect(id);
                actor._tmHoverSwitchBound = false;
            } catch (_e) {}
        }
        this._menubarHoverActors = [];
    }

    _removeFlyoutKeyHandler() {
        if (this._flyoutKeyId) {
            global.stage.disconnect(this._flyoutKeyId);
            this._flyoutKeyId = 0;
        }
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
                    const sigId = proxy.connect('g-signal', (_p, _sender, signalName, params) => {
                        if (signalName === 'ApplicationsChanged') {
                            this._refreshAppsCache();
                        } else if (signalName === 'PlacesChanged') {
                            this._refreshPlacesCache();
                        } else if (signalName === 'SystemStateChanged') {
                            const [sub] = params ? params.deep_unpack() : ['all'];
                            this._refreshSystemSubsystem(sub);
                        }
                    });
                    this._daemonSigIds.push([proxy, sigId]);
                    this._setAbsorbing(true);
                    this._refreshAppsCache();
                    this._refreshPlacesCache();
                    this._refreshAllSystemStates();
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
                uri.startsWith('computer:') || uri.startsWith('network:') ||
                uri.startsWith('recent:'))) {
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

        // 1. Absorbed Go navigation actions when Ammonite Files is focused.
        // 2.2-9 (David, #8): Open Parent is removed. Back/Forward are shown
        // only when the focused Ammonite Files window is a browser-mode
        // window: ammonite-shell >= 0.4.18 exports the per-window state
        // win.ammonite-spatial (true while the window is spatial). In spatial
        // mode, or with an older ammonite-shell that lacks the state, the rows
        // and their separator are omitted so there is no double separator
        // between Recent Documents and Home.
        const spatial = this._resolve('win.ammonite-spatial');
        const spatialState = spatial ? spatial.group.get_action_state(spatial.name) : null;
        const browserMode = spatialState !== null && spatialState.get_boolean() === false;
        if (browserMode) {
            const back = this._resolve('win.slot.back');
            const fwd = this._resolve('win.slot.forward');
            let added = false;
            for (const [lbl, iconName, resolved] of [
                ['Back', 'go-previous-symbolic', back],
                ['Forward', 'go-next-symbolic', fwd],
            ]) {
                if (!resolved)
                    continue;
                const mi = this._makeIconMenuItem(lbl, iconName, 'go-next-symbolic', () => {
                    resolved.group.activate_action(resolved.name, null);
                });
                mi.setSensitive(resolved.group.get_action_enabled(resolved.name));
                menu.addMenuItem(mi);
                added = true;
            }
            if (added)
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

        // 6. Recent Documents is built below and pinned to the top (2.2-4).
        const recentSub = new FlyoutSubMenuItem('Recent Documents', true);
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
        // 2.2-4 (David): Recent Documents is a flyout near the top of the
        // Ammonite menu. Clicking the row itself opens recent:/// in Ammonite
        // Files and closes the menu; hovering still opens the flyout.
        recentSub.onActivateClick = () => this._openUri('recent:///');
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(), 0);
        menu.addMenuItem(recentSub, 0);
        // 2.2-7 (David, #6): Mountable Volumes flyout at the very top of the
        // Ammonite menu so unmounted disks can be mounted directly.
        menu.addMenuItem(this._buildMountableVolumesSubmenu(), 0);
        this._setupFlyouts(menu);
    }

    _initVolumeMonitor() {
        this._volumeMonitor = Gio.VolumeMonitor.get();
        const onChange = () => {
            this._refreshPlacesCache();
            if (this._favBtn?.menu?.isOpen)
                this._rebuildFavoritesMenu(this._favBtn.menu);
        };
        this._volMonitorIds = [
            'volume-added',
            'volume-removed',
            'volume-changed',
            'mount-added',
            'mount-removed',
        ].map(sig => this._volumeMonitor.connect(sig, onChange));
    }

    _teardownVolumeMonitor() {
        if (this._volumeMonitor && this._volMonitorIds) {
            for (const id of this._volMonitorIds) {
                try {
                    this._volumeMonitor.disconnect(id);
                } catch (_e) {}
            }
        }
        this._volMonitorIds = null;
        this._volumeMonitor = null;
    }

    _buildMountableVolumesSubmenu() {
        const sub = new FlyoutSubMenuItem('Mountable Volumes', true);
        sub.icon.icon_name = 'drive-removable-media-symbolic';
        sub.add_style_class_name('top-menubar-item');
        sub.accessible_role = Atk.Role.MENU;
        sub.accessible_name = 'Mountable Volumes';

        const vm = this._volumeMonitor ?? Gio.VolumeMonitor.get();
        let volumes = [];
        try {
            volumes = vm.get_volumes().filter(v => v.can_mount() && !v.get_mount());
        } catch (_e) {
            volumes = [];
        }
        volumes.sort((a, b) => (a.get_name() ?? '').localeCompare(b.get_name() ?? ''));

        if (volumes.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('No Unmounted Volumes');
            empty.setSensitive(false);
            sub.menu.addMenuItem(empty);
            return sub;
        }

        for (const vol of volumes) {
            const rawName = vol.get_name() || 'Unnamed Volume';
            const dev = vol.get_identifier('unix-device');
            const label = dev && !rawName.includes(dev) ? `${rawName} (${dev})` : rawName;

            const item = new PopupMenu.PopupMenuItem(label);
            item.add_style_class_name('top-menubar-item');
            item.accessible_role = Atk.Role.MENU_ITEM;
            item.accessible_name = `Mount ${label}`;

            let iconWidget;
            const gicon = vol.get_icon();
            if (gicon) {
                iconWidget = new St.Icon({
                    gicon,
                    fallback_icon_name: 'drive-harddisk-symbolic',
                    icon_size: 16,
                    style_class: 'top-menubar-item-icon',
                    y_align: Clutter.ActorAlign.CENTER,
                });
            } else {
                iconWidget = makeIcon('drive-harddisk-symbolic', 'drive-harddisk-symbolic', 16);
            }
            item.insert_child_at_index(iconWidget, 1);

            item.connect('activate', () => this._mountVolume(vol, rawName));
            sub.menu.addMenuItem(item);
        }
        return sub;
    }

    _mountVolume(vol, label) {
        let mountOp = null;
        try {
            mountOp = new ShellMountOperation.ShellMountOperation(vol).mountOp;
        } catch (_e) {
            mountOp = null;
        }
        vol.mount(Gio.MountMountFlags.NONE, mountOp, null, (v, res) => {
            try {
                v.mount_finish(res);
                const mount = v.get_mount();
                const root = mount?.get_root();
                if (root)
                    this._openUri(root.get_uri());
                this._refreshPlacesCache();
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED_HANDLED))
                    Main.notifyError(`Unable to mount “${label}”`, e.message ?? String(e));
            }
        });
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
            const catItem = new FlyoutSubMenuItem(cat.name, true);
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
            menu.addMenuItem(catItem);
        }
        this._setupFlyouts(menu);
    }

    // --- Quick Settings breakup: standalone right-side icon menus & inline volume slider (#3) ---

    _alignRightUnderButton(menu, button) {
        menu.actor.add_style_class_name('top-menubar-popup');
        this._attachPin(menu, button, (bp, target) => {
            if (!button.has_allocation())
                return null;
            const tw = target.get_allocation_box().get_width();
            const bw = button.get_allocation_box().get_width();
            const mon = Main.layoutManager.findMonitorForActor(button) ?? Main.layoutManager.primaryMonitor;
            const bx = this._stageLayoutX(button);
            const rightAligned = bx + bw - tw;
            return Math.max(mon.x, Math.min(rightAligned, mon.x + mon.width - tw));
        });
    }

    // --- 2.2-6: keyboard layout indicator shows its full short name (#5) ---
    // GNOME Shell 50 St.Labels ellipsize END by default, so their minimum width
    // collapses to ~1px. With the extra right-side indicators on a 1366px panel,
    // the right box gets squeezed and the layout label ("en", "fr", "de", "chr")
    // shrinks to "..". Turning ellipsize off makes the label's minimum width its
    // full text width, so it is never squeezed. Labels are rebuilt on
    // sources-changed, so re-apply whenever the container gains a child.
    _fixKeyboardIndicator() {
        const kb = Main.panel.statusArea.keyboard;
        const container = kb?._container;
        if (!container)
            return;
        this._kbContainer = container;
        this._kbSavedEllipsize = new Map();
        this._applyKeyboardNoEllipsize();
        this._kbChildAddedId = container.connect('child-added', () => this._applyKeyboardNoEllipsize());
    }

    _applyKeyboardNoEllipsize() {
        if (!this._kbContainer)
            return;
        for (const label of this._kbContainer.get_children()) {
            const ct = label.get_clutter_text?.();
            if (!ct)
                continue;
            if (!this._kbSavedEllipsize.has(label))
                this._kbSavedEllipsize.set(label, ct.get_ellipsize());
            ct.set_ellipsize(Pango.EllipsizeMode.NONE);
        }
        this._kbContainer.queue_relayout();
    }

    _restoreKeyboardIndicator() {
        if (this._kbContainer && this._kbChildAddedId) {
            try {
                this._kbContainer.disconnect(this._kbChildAddedId);
            } catch (_e) {}
        }
        this._kbChildAddedId = 0;
        if (this._kbSavedEllipsize) {
            for (const [label, mode] of this._kbSavedEllipsize) {
                try {
                    label.get_clutter_text?.()?.set_ellipsize(mode);
                } catch (_e) {}
            }
            this._kbSavedEllipsize = null;
        }
        try {
            this._kbContainer?.queue_relayout();
        } catch (_e) {}
        this._kbContainer = null;
    }

    _hideQuickSettings() {
        const qs = Main.panel.statusArea.quickSettings?.container;
        if (!qs)
            return;
        if (this._qsSavedVisible === null)
            this._qsSavedVisible = qs.visible;
        qs.visible = false;
    }

    _restoreQuickSettings() {
        const qs = Main.panel.statusArea.quickSettings?.container;
        if (qs && this._qsSavedVisible !== null) {
            try {
                qs.visible = this._qsSavedVisible;
            } catch (_e) {}
        }
        this._qsSavedVisible = null;
    }

    _initSystemSettings() {
        try {
            this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._settingsSigIds.push([
                this._ifaceSettings,
                this._ifaceSettings.connect('changed::color-scheme', () => {
                    this._updateDisplayModeUi();
                    this._syncLightDarkUi();
                }),
            ]);
        } catch (_e) {
            this._ifaceSettings = null;
        }
        try {
            this._colorSettings = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
            this._settingsSigIds.push([
                this._colorSettings,
                this._colorSettings.connect('changed::night-light-enabled', () => this._updateDisplayModeUi()),
            ]);
        } catch (_e) {
            this._colorSettings = null;
        }
        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            this._settingsSigIds.push([
                this._notifSettings,
                this._notifSettings.connect('changed::show-banners', () => this._updateDndUi()),
            ]);
        } catch (_e) {
            this._notifSettings = null;
        }
    }

    _teardownSystemSettings() {
        for (const [obj, id] of this._settingsSigIds ?? []) {
            try {
                obj.disconnect(id);
            } catch (_e) {}
        }
        this._settingsSigIds = [];
        this._ifaceSettings = null;
        this._colorSettings = null;
        this._notifSettings = null;
    }

    _callDaemonJson(method, onDone) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            method,
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (proxy, res) => {
                try {
                    const out = proxy.call_finish(res);
                    const [jsonStr] = out.deep_unpack();
                    const parsed = JSON.parse(jsonStr);
                    if (onDone && this._menubarBox)
                        onDone(parsed);
                } catch (e) {
                    console.warn('top-menubar: ' + method + ' error: ' + e.message);
                }
            }
        );
    }

    _callDaemonArgs(method, sig, args, onDone = null) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            method,
            sig ? new GLib.Variant(sig, args) : null,
            Gio.DBusCallFlags.NONE,
            10000,
            null,
            (proxy, res) => {
                try {
                    const out = proxy.call_finish(res);
                    const [ok] = out.deep_unpack();
                    if (onDone && this._menubarBox)
                        onDone(Boolean(ok));
                } catch (e) {
                    console.warn('top-menubar: ' + method + ' error: ' + e.message);
                    if (onDone && this._menubarBox)
                        onDone(false);
                }
            }
        );
    }

    _callDaemonJsonArgs(method, sig, args, onDone = null) {
        if (!this._daemonProxy)
            return;
        this._daemonProxy.call(
            method,
            sig ? new GLib.Variant(sig, args) : null,
            Gio.DBusCallFlags.NONE,
            10000,
            null,
            (proxy, res) => {
                try {
                    const out = proxy.call_finish(res);
                    const [jsonStr] = out.deep_unpack();
                    const parsed = JSON.parse(jsonStr);
                    if (onDone && this._menubarBox)
                        onDone(parsed);
                } catch (e) {
                    console.warn('top-menubar: ' + method + ' error: ' + e.message);
                    if (onDone && this._menubarBox)
                        onDone(null);
                }
            }
        );
    }

    _launchSettings(panel = '') {
        try {
            const argv = panel ? ['gnome-control-center', panel] : ['gnome-control-center'];
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.warn('top-menubar: failed to launch gnome-control-center: ' + e.message);
        }
    }

    _enableRightControls() {
        this._enableVolumeControl();
        this._enableBluetoothButton();
        this._enableNetworkButton();
        this._enablePowerProfileButton();
        this._enableDisplayModeButton();
        this._enablePowerButton();
        // 2.2-3: a cursor slammed into the top-right corner is clamped to x == monitor width,
        // one pixel past the stage, so the click falls through to Meta.Stage instead of the
        // Power button. Catch those primary clicks on the stage and toggle the Power menu.
        this._cornerClickId = global.stage.connect('button-press-event', (_stage, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const btn = this._powerBtn;
            if (!btn || !btn.visible || !btn.menu || Main.overview.visible)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            const mon = Main.layoutManager.primaryMonitor;
            const ph = Math.max(Main.panel.height || 32, 24);
            if (mon && x >= mon.x + mon.width - 2 && x <= mon.x + mon.width + 1 &&
                y >= mon.y && y < mon.y + ph) {
                const src = event.get_source();
                if (src && (src === btn || btn.contains(src)))
                    return Clutter.EVENT_PROPAGATE;
                btn.menu.toggle();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._syncAudioNannyIntegration();
        this._arrangeRightBox();

        // Periodic light background refresh (every 10s) for top-bar status icons
        this._systemPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            if (!this._menubarBox)
                return GLib.SOURCE_REMOVE;
            this._refreshAllSystemStates();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _disableRightControls() {
        if (this._systemPollId) {
            GLib.source_remove(this._systemPollId);
            this._systemPollId = 0;
        }
        this._detachAudioNannyScroll();
        this._disableVolumeControl();
        for (const key of ['_btBtn', '_netBtn', '_ppdBtn', '_displayBtn', '_powerBtn']) {
            if (this[key]) {
                try {
                    this[key].destroy();
                } catch (_e) {}
                this[key] = null;
            }
        }
        this._rightButtons = [];
        this._btIcon = null;
        this._netIcon = null;
        this._ppdIcon = null;
        this._displayIcon = null;
        this._dndSwitchItem = null;
    }

    _refreshSystemSubsystem(sub) {
        if (sub === 'bluetooth' || sub === 'all')
            this._refreshBluetoothState();
        if (sub === 'network' || sub === 'all')
            this._refreshNetworkState();
        if (sub === 'power-profile' || sub === 'all')
            this._refreshPowerProfileState();
        if (sub === 'volume' || sub === 'all')
            this._refreshVolumeFromDaemon();
        if (sub === 'display' || sub === 'all')
            this._updateDisplayModeUi();
        if (sub === 'dnd' || sub === 'all')
            this._updateDndUi();
    }

    _refreshAllSystemStates() {
        this._refreshBluetoothState();
        this._refreshNetworkState();
        this._refreshPowerProfileState();
        if (!this._volSink)
            this._refreshVolumeFromDaemon();
        this._updateDisplayModeUi();
        this._updateDndUi();
    }

    // --- Right box overflow: keep Power Mode / Display Mode / Power on screen ---
    // GNOME Shell's panel gives _rightBox at most half the panel width
    // (sideWidth = allocWidth / 2) and right-aligns it. When the right-side
    // indicators need more than that (1366px panel: half is 683px), the box is
    // narrower than its contents and the rightmost items (Power Mode, Display
    // Mode, Power) end up past the right screen edge. David: "items should flow
    // from the right to the left freely and not be restricted only to the right
    // half of the screen." So whenever the panel allocates the right box
    // narrower than its natural width, re-allocate it at its natural width,
    // growing left into the empty space between the left menus and the right
    // indicators (never past the left box) and keeping its right edge on the
    // screen edge (ammonite-top-menubar#7).
    _fitRightBoxToContents() {
        if (this._fittingRightBox)
            return;
        const panel = Main.panel;
        const rb = panel?._rightBox;
        if (!rb || !rb.has_allocation() || !panel.has_allocation())
            return;
        if (rb.get_text_direction() === Clutter.TextDirection.RTL)
            return;
        const panelBox = panel.get_allocation_box();
        const panelW = panelBox.x2 - panelBox.x1;
        const box = rb.get_allocation_box();
        const curW = box.x2 - box.x1;
        const [, natW] = rb.get_preferred_width(-1);
        if (natW <= curW + 1)
            return;
        let x1 = Math.max(0, Math.floor(panelW - natW));
        const lb = panel._leftBox;
        if (lb?.has_allocation()) {
            const lbBox = lb.get_allocation_box();
            x1 = Math.max(x1, Math.ceil(lbBox.x2) + 6);
        }
        if (x1 >= box.x1)
            return;
        const childBox = new Clutter.ActorBox();
        childBox.x1 = x1;
        childBox.y1 = box.y1;
        childBox.x2 = panelW;
        childBox.y2 = box.y2;
        this._fittingRightBox = true;
        try {
            rb.allocate(childBox);
        } finally {
            this._fittingRightBox = false;
        }
    }

    _installRightBoxFit() {
        const rb = Main.panel?._rightBox;
        if (!rb || this._rightBoxFitAllocId)
            return;
        this._fittingRightBox = false;
        this._rightBoxFitAllocId = rb.connect('notify::allocation', () => {
            try {
                this._fitRightBoxToContents();
            } catch (_e) {}
        });
        Main.panel.queue_relayout();
    }

    _uninstallRightBoxFit() {
        const rb = Main.panel?._rightBox;
        if (this._rightBoxFitAllocId) {
            try {
                rb?.disconnect(this._rightBoxFitAllocId);
            } catch (_e) {}
            this._rightBoxFitAllocId = 0;
        }
        this._fittingRightBox = false;
        Main.panel?.queue_relayout();
    }

    _arrangeRightBox() {
        const rb = Main.panel._rightBox;
        if (!rb)
            return;
        // Desired rightmost sequence (left to right):
        // [ammonite-sound-nanny (if installed)] [volume slider] [bluetooth] [network] [power-profile] [display-mode] [power @ 0px right]
        const ordered = [];
        const soundNanny = Main.panel.statusArea['ammonite-sound-nanny']?.container;
        if (soundNanny && soundNanny.get_parent() === rb)
            ordered.push(soundNanny);
        for (const btn of [this._volBtn, this._btBtn, this._netBtn, this._ppdBtn, this._displayBtn, this._powerBtn]) {
            if (btn?.container && btn.container.get_parent() === rb)
                ordered.push(btn.container);
        }
        for (const child of ordered) {
            rb.set_child_above_sibling(child, null);
        }
    }

    // --- 1. Audio Nanny integration + inline 3x volume slider ---

    _detachAudioNannyScroll() {
        if (this._soundNannyScrollSig) {
            const [actor, id] = this._soundNannyScrollSig;
            try {
                actor.disconnect(id);
            } catch (_e) {}
            this._soundNannyScrollSig = null;
        }
    }

    _syncAudioNannyIntegration() {
        const nanny = Main.panel.statusArea['ammonite-sound-nanny'];
        const hasNanny = Boolean(nanny && nanny.visible && nanny.container?.visible);
        if (this._volFallbackBtn)
            this._volFallbackBtn.visible = !hasNanny;
        if (this._volBtn) {
            if (hasNanny)
                this._volBtn.add_style_class_name('top-menubar-volume-attached');
            else
                this._volBtn.remove_style_class_name('top-menubar-volume-attached');
        }
        if (hasNanny) {
            if (!this._soundNannyScrollSig || this._soundNannyScrollSig[0] !== nanny) {
                this._detachAudioNannyScroll();
                const sid = nanny.connect('scroll-event', (_actor, event) => this._onVolumeScroll(event));
                this._soundNannyScrollSig = [nanny, sid];
            }
            nanny.add_style_class_name('top-menubar-right-btn');
        } else {
            this._detachAudioNannyScroll();
        }
    }

    _enableVolumeControl() {
        const btn = new PanelMenu.Button(0.0, 'Volume', true);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.add_style_class_name('top-menubar-volume-btn');
        btn.accessible_name = 'Volume';

        const box = new St.BoxLayout({
            style_class: 'top-menubar-volume-box',
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });

        // Fallback icon shown ONLY when ammonite-sound-nanny is not active (no duplicate icon!)
        const fallbackBtn = new St.Button({
            style_class: 'top-menubar-vol-mute-btn',
            reactive: true,
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Mute Volume',
        });
        const fallbackIcon = new St.Icon({
            icon_name: 'audio-volume-high-symbolic',
            icon_size: 16,
            style_class: 'system-status-icon top-menubar-vol-icon',
        });
        fallbackBtn.set_child(fallbackIcon);
        fallbackBtn.connect('clicked', () => this._toggleVolumeMute());

        // Inline volume slider: exact 3x icon width (3 * 16px = 48px), draggable + wheel-scrollable
        const slider = new Slider.Slider(0.5);
        slider.add_style_class_name('top-menubar-volume-slider');
        slider.width = 48;
        slider.y_align = Clutter.ActorAlign.CENTER;
        slider.reactive = true;
        slider.can_focus = true;
        slider.accessible_name = 'Volume Slider';

        slider.connect('notify::value', () => {
            if (this._volSyncing)
                return;
            this._applyVolumeValue(slider.value);
        });
        slider.connect('scroll-event', (_a, event) => this._onVolumeScroll(event));
        box.connect('scroll-event', (_a, event) => this._onVolumeScroll(event));
        btn.connect('scroll-event', (_a, event) => this._onVolumeScroll(event));
        btn.connect('button-press-event', (_a, event) => {
            if (event.get_button() === Clutter.BUTTON_MIDDLE) {
                this._toggleVolumeMute();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        box.add_child(fallbackBtn);
        box.add_child(slider);
        btn.add_child(box);

        this._volBtn = btn;
        this._volFallbackBtn = fallbackBtn;
        this._volFallbackIcon = fallbackIcon;
        this._volSlider = slider;

        Main.panel.addToStatusArea('top-menubar-volume', btn,
            Main.panel._rightBox.get_n_children(), 'right');

        this._connectVolumeMixer();
        this._refreshVolumeFromDaemon();
    }

    _connectVolumeMixer() {
        try {
            const mixer = Volume.getMixerControl();
            this._volMixer = mixer;
            this._volMixerIds = [
                mixer.connect('state-changed', () => this._bindDefaultSink()),
                mixer.connect('default-sink-changed', () => this._bindDefaultSink()),
            ];
            this._bindDefaultSink();
        } catch (e) {
            console.warn('top-menubar: Gvc mixer unavailable, using daemon fallback: ' + e.message);
        }
    }

    _unbindDefaultSink() {
        if (this._volSink) {
            for (const id of this._volSinkIds ?? []) {
                try {
                    this._volSink.disconnect(id);
                } catch (_e) {}
            }
        }
        this._volSink = null;
        this._volSinkIds = [];
    }

    _bindDefaultSink() {
        this._unbindDefaultSink();
        const sink = this._volMixer?.get_default_sink?.();
        if (!sink)
            return;
        this._volSink = sink;
        this._volSinkIds = [
            sink.connect('notify::volume', () => this._syncVolumeFromSink()),
            sink.connect('notify::is-muted', () => this._syncVolumeFromSink()),
        ];
        this._syncVolumeFromSink();
    }

    _syncVolumeFromSink() {
        if (!this._volSink || !this._volSlider || !this._volMixer)
            return;
        const maxVol = this._volMixer.get_vol_max_norm() || 65536;
        const muted = Boolean(this._volSink.is_muted);
        const pct = Math.max(0, Math.min(1, (this._volSink.volume || 0) / maxVol));
        this._setSliderUi(pct, muted);
    }

    _setSliderUi(pct, muted) {
        if (!this._volSlider)
            return;
        this._volSyncing = true;
        try {
            this._volSlider.value = muted ? 0 : Math.max(0, Math.min(1, pct));
            if (muted)
                this._volSlider.add_style_class_name('top-menubar-volume-muted');
            else
                this._volSlider.remove_style_class_name('top-menubar-volume-muted');
            if (this._volFallbackIcon) {
                let iconName = 'audio-volume-high-symbolic';
                if (muted || pct <= 0.001)
                    iconName = 'audio-volume-muted-symbolic';
                else if (pct < 0.34)
                    iconName = 'audio-volume-low-symbolic';
                else if (pct < 0.67)
                    iconName = 'audio-volume-medium-symbolic';
                this._volFallbackIcon.icon_name = iconName;
            }
        } finally {
            this._volSyncing = false;
        }
    }

    _refreshVolumeFromDaemon() {
        this._callDaemonJson('GetVolumeState', st => {
            if (!st?.available || this._volSink)
                return;
            this._setSliderUi(st.volume, st.muted);
        });
    }

    _applyVolumeValue(val) {
        const clamped = Math.max(0, Math.min(1, val));
        if (this._volSink && this._volMixer) {
            const maxVol = this._volMixer.get_vol_max_norm() || 65536;
            if (clamped > 0 && this._volSink.is_muted)
                this._volSink.change_is_muted(false);
            this._volSink.volume = Math.round(clamped * maxVol);
            this._volSink.push_volume();
            this._setSliderUi(clamped, false);
        } else {
            this._setSliderUi(clamped, clamped <= 0.001);
            this._callDaemonArgs('SetVolume', '(d)', [clamped]);
        }
    }

    _toggleVolumeMute() {
        if (this._volSink) {
            this._volSink.change_is_muted(!this._volSink.is_muted);
            this._syncVolumeFromSink();
        } else {
            this._callDaemonArgs('ToggleMute', null, null, () => this._refreshVolumeFromDaemon());
        }
    }

    _onVolumeScroll(event) {
        if (!this._volSlider)
            return Clutter.EVENT_PROPAGATE;
        const dir = event.get_scroll_direction();
        let delta = 0;
        if (dir === Clutter.ScrollDirection.UP) {
            delta = 0.05;
        } else if (dir === Clutter.ScrollDirection.DOWN) {
            delta = -0.05;
        } else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            delta = -dy * 0.05;
        } else {
            return Clutter.EVENT_PROPAGATE;
        }
        const base = this._volSink && this._volMixer
            ? (this._volSink.volume || 0) / (this._volMixer.get_vol_max_norm() || 65536)
            : this._volSlider.value;
        const next = Math.max(0, Math.min(1, base + delta));
        this._applyVolumeValue(next);
        return Clutter.EVENT_STOP;
    }

    _disableVolumeControl() {
        this._unbindDefaultSink();
        if (this._volMixer) {
            for (const id of this._volMixerIds ?? []) {
                try {
                    this._volMixer.disconnect(id);
                } catch (_e) {}
            }
        }
        this._volMixer = null;
        this._volMixerIds = [];
        if (this._volBtn) {
            try {
                this._volBtn.destroy();
            } catch (_e) {}
            this._volBtn = null;
        }
        this._volFallbackBtn = null;
        this._volFallbackIcon = null;
        this._volSlider = null;
    }

    // --- 2. Standalone Bluetooth Menu (with Connect/Disconnect toggle + Battery level) ---

    _enableBluetoothButton() {
        const btn = new PanelMenu.Button(0.0, 'Bluetooth', false);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Bluetooth';

        const icon = new St.Icon({
            icon_name: 'bluetooth-active-symbolic',
            style_class: 'system-status-icon',
        });
        btn.add_child(icon);

        this._alignRightUnderButton(btn.menu, btn);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._rebuildBluetoothMenu(btn.menu);
                this._refreshBluetoothState(() => {
                    if (btn.menu.isOpen)
                        this._rebuildBluetoothMenu(btn.menu);
                });
            }
        });

        this._rebuildBluetoothMenu(btn.menu);
        Main.panel.addToStatusArea('top-menubar-bluetooth', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._btBtn = btn;
        this._btIcon = icon;
    }

    _refreshBluetoothState(onDone = null) {
        this._callDaemonJson('GetBluetoothState', st => {
            this._btCache = st;
            this._updateBluetoothIcon();
            if (this._btBtn && !this._btBtn.menu.isOpen)
                this._rebuildBluetoothMenu(this._btBtn.menu);
            if (onDone)
                onDone(st);
        });
    }

    _updateBluetoothIcon() {
        if (!this._btIcon)
            return;
        const st = this._btCache;
        if (!st || !st.available || !st.powered) {
            this._btIcon.icon_name = 'bluetooth-disabled-symbolic';
            return;
        }
        const anyConnected = (st.devices ?? []).some(d => d.connected);
        this._btIcon.icon_name = anyConnected
            ? 'bluetooth-active-symbolic'
            : 'bluetooth-disconnected-symbolic';
    }

    _rebuildBluetoothMenu(menu) {
        menu.removeAll();
        const st = this._btCache;
        const available = Boolean(st?.available);
        const powered = Boolean(st?.powered);

        const powerItem = new PopupMenu.PopupSwitchMenuItem('Bluetooth', powered);
        powerItem.setSensitive(available);
        powerItem.connect('toggled', (_item, state) => {
            this._callDaemonArgs('SetBluetoothPowered', '(b)', [state], () => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    if (this._menubarBox)
                        this._refreshBluetoothState(() => {
                            if (menu.isOpen)
                                this._rebuildBluetoothMenu(menu);
                        });
                    return GLib.SOURCE_REMOVE;
                });
            });
        });
        menu.addMenuItem(powerItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const devices = st?.devices ?? [];
        if (!available) {
            const mi = new PopupMenu.PopupMenuItem('No Bluetooth adapter');
            mi.setSensitive(false);
            menu.addMenuItem(mi);
        } else if (!powered) {
            const mi = new PopupMenu.PopupMenuItem('Bluetooth is off');
            mi.setSensitive(false);
            menu.addMenuItem(mi);
        } else if (devices.length === 0) {
            const mi = new PopupMenu.PopupMenuItem('No paired devices');
            mi.setSensitive(false);
            menu.addMenuItem(mi);
        } else {
            for (const dev of devices) {
                const row = new PopupMenu.PopupBaseMenuItem({
                    style_class: 'top-menubar-bt-item',
                });
                row.accessible_role = Atk.Role.MENU_ITEM;
                row.accessible_name = dev.battery_percentage != null
                    ? dev.name + ' (' + dev.battery_percentage + '%)'
                    : dev.name;

                row.add_child(makeIcon(dev.icon, 'bluetooth-active-symbolic', 16));

                const nameLabel = new St.Label({
                    text: dev.name,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    style_class: dev.connected ? 'top-menubar-bt-connected' : 'top-menubar-bt-disconnected',
                });
                row.add_child(nameLabel);

                // Battery icon + percentage next to every Bluetooth device reporting battery
                if (dev.battery_percentage !== null && dev.battery_percentage !== undefined) {
                    const batBox = new St.BoxLayout({
                        style_class: 'top-menubar-bt-battery',
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    batBox.add_child(new St.Icon({
                        icon_name: dev.battery_icon || 'battery-level-50-symbolic',
                        icon_size: 14,
                        style_class: 'top-menubar-bt-battery-icon',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    batBox.add_child(new St.Label({
                        text: String(dev.battery_percentage) + '%',
                        style_class: 'top-menubar-bt-battery-label',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    row.add_child(batBox);
                }

                const toggle = new PopupMenu.Switch(Boolean(dev.connected));
                toggle.y_align = Clutter.ActorAlign.CENTER;
                row.add_child(toggle);

                row.connect('activate', () => {
                    const nextState = !dev.connected;
                    toggle.state = nextState;
                    this._callDaemonArgs('ConnectBluetoothDevice', '(sb)', [dev.path, nextState], () => {
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                            if (this._menubarBox)
                                this._refreshBluetoothState(() => {
                                    if (menu.isOpen)
                                        this._rebuildBluetoothMenu(menu);
                                });
                            return GLib.SOURCE_REMOVE;
                        });
                    });
                });
                menu.addMenuItem(row);
            }
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addMenuItem(this._makeIconMenuItem(
            'Bluetooth Settings…',
            'preferences-system-symbolic',
            'emblem-system-symbolic',
            () => this._launchSettings('bluetooth')
        ));
        configureMenuScrolling(menu, 480);
    }

    // --- 3. Standalone Network / Wired Menu (NetworkManager D-Bus) ---

    _enableNetworkButton() {
        const btn = new PanelMenu.Button(0.0, 'Network', false);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Network';

        const icon = new St.Icon({
            icon_name: 'network-wired-symbolic',
            style_class: 'system-status-icon',
        });
        btn.add_child(icon);

        this._alignRightUnderButton(btn.menu, btn);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._rebuildNetworkMenu(btn.menu);
                this._refreshNetworkState(() => {
                    if (btn.menu.isOpen)
                        this._rebuildNetworkMenu(btn.menu);
                });
            }
        });

        this._rebuildNetworkMenu(btn.menu);
        Main.panel.addToStatusArea('top-menubar-network', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._netBtn = btn;
        this._netIcon = icon;
    }

    _refreshNetworkState(onDone = null) {
        this._callDaemonJson('GetNetworkState', st => {
            this._netCache = st;
            this._updateNetworkIcon();
            if (this._netBtn && !this._netBtn.menu.isOpen)
                this._rebuildNetworkMenu(this._netBtn.menu);
            if (onDone)
                onDone(st);
        });
    }

    _updateNetworkIcon() {
        if (!this._netIcon)
            return;
        const st = this._netCache;
        if (!st || !st.available || !st.networking_enabled || !st.connected) {
            this._netIcon.icon_name = 'network-wired-disconnected-symbolic';
            return;
        }
        if (st.primary_type === 'wifi')
            this._netIcon.icon_name = 'network-wireless-symbolic';
        else if (st.primary_type === 'tun' || st.primary_type === 'wireguard')
            this._netIcon.icon_name = 'network-vpn-symbolic';
        else
            this._netIcon.icon_name = 'network-wired-symbolic';
    }

    _networkConnIcon(connType) {
        if (!connType)
            return 'network-wired-symbolic';
        if (connType.includes('wireless') || connType.includes('wifi'))
            return 'network-wireless-symbolic';
        if (connType.includes('vpn') || connType.includes('tun') || connType.includes('wireguard'))
            return 'network-vpn-symbolic';
        return 'network-wired-symbolic';
    }

    _rebuildNetworkMenu(menu) {
        menu.removeAll();
        const st = this._netCache;
        const available = Boolean(st?.available);

        const netSwitch = new PopupMenu.PopupSwitchMenuItem('Networking', Boolean(st?.networking_enabled));
        netSwitch.setSensitive(available);
        netSwitch.connect('toggled', (_item, state) => {
            this._callDaemonArgs('SetNetworkingEnabled', '(b)', [state], () => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                    if (this._menubarBox)
                        this._refreshNetworkState(() => {
                            if (menu.isOpen)
                                this._rebuildNetworkMenu(menu);
                        });
                    return GLib.SOURCE_REMOVE;
                });
            });
        });
        menu.addMenuItem(netSwitch);

        if (available && st.has_wifi) {
            const wifiSwitch = new PopupMenu.PopupSwitchMenuItem('Wi-Fi', Boolean(st.wireless_enabled));
            wifiSwitch.connect('toggled', (_item, state) => {
                this._callDaemonArgs('SetWirelessEnabled', '(b)', [state], () => {
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
                        if (this._menubarBox)
                            this._refreshNetworkState(() => {
                                if (menu.isOpen)
                                    this._rebuildNetworkMenu(menu);
                            });
                        return GLib.SOURCE_REMOVE;
                    });
                });
            });
            menu.addMenuItem(wifiSwitch);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const conns = st?.connections ?? [];
        const devs = st?.devices ?? [];
        if (!available) {
            const mi = new PopupMenu.PopupMenuItem('NetworkManager unavailable');
            mi.setSensitive(false);
            menu.addMenuItem(mi);
        } else if (conns.length > 0) {
            for (const c of conns) {
                const row = new PopupMenu.PopupBaseMenuItem({
                    style_class: 'top-menubar-net-item',
                });
                row.add_child(makeIcon(this._networkConnIcon(c.conn_type), 'network-wired-symbolic', 16));
                row.add_child(new St.Label({
                    text: c.id,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const toggle = new PopupMenu.Switch(Boolean(c.active));
                toggle.y_align = Clutter.ActorAlign.CENTER;
                row.add_child(toggle);
                row.connect('activate', () => {
                    const activate = !c.active;
                    const targetPath = activate ? c.path : c.active_path;
                    if (!targetPath)
                        return;
                    toggle.state = activate;
                    this._callDaemonArgs('ToggleNetworkConnection', '(sb)', [targetPath, activate], () => {
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                            if (this._menubarBox)
                                this._refreshNetworkState(() => {
                                    if (menu.isOpen)
                                        this._rebuildNetworkMenu(menu);
                                });
                            return GLib.SOURCE_REMOVE;
                        });
                    });
                });
                menu.addMenuItem(row);
            }
        } else if (devs.length > 0) {
            for (const d of devs) {
                const label = d.active_connection_id
                    ? d.iface + ' — ' + d.active_connection_id
                    : d.iface + ' — ' + d.state_label;
                const mi = new PopupMenu.PopupMenuItem(label);
                mi.setSensitive(false);
                menu.addMenuItem(mi);
            }
        } else {
            const mi = new PopupMenu.PopupMenuItem('No connections');
            mi.setSensitive(false);
            menu.addMenuItem(mi);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addMenuItem(this._makeIconMenuItem(
            'Network Settings…',
            'preferences-system-symbolic',
            'emblem-system-symbolic',
            () => this._launchSettings('network')
        ));
        configureMenuScrolling(menu, 480);
    }

    // --- 4. Standalone Power Mode / Profile Menu (power-profiles-daemon) ---

    _enablePowerProfileButton() {
        const btn = new PanelMenu.Button(0.0, 'Power Mode', false);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Power Mode';

        const icon = new St.Icon({
            icon_name: 'power-profile-balanced-symbolic',
            style_class: 'system-status-icon',
        });
        btn.add_child(icon);

        this._alignRightUnderButton(btn.menu, btn);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._rebuildPowerProfileMenu(btn.menu);
                this._refreshPowerProfileState(() => {
                    if (btn.menu.isOpen)
                        this._rebuildPowerProfileMenu(btn.menu);
                });
            }
        });

        this._rebuildPowerProfileMenu(btn.menu);
        Main.panel.addToStatusArea('top-menubar-power-profile', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._ppdBtn = btn;
        this._ppdIcon = icon;
    }

    _refreshPowerProfileState(onDone = null) {
        this._callDaemonJson('GetPowerProfileState', st => {
            this._ppdCache = st;
            this._updatePowerProfileIcon();
            if (this._ppdBtn && !this._ppdBtn.menu.isOpen)
                this._rebuildPowerProfileMenu(this._ppdBtn.menu);
            if (onDone)
                onDone(st);
        });
    }

    _powerProfileIconName(profile) {
        if (profile === 'performance')
            return 'power-profile-performance-symbolic';
        if (profile === 'power-saver')
            return 'power-profile-power-saver-symbolic';
        return 'power-profile-balanced-symbolic';
    }

    _updatePowerProfileIcon() {
        if (!this._ppdIcon)
            return;
        const active = this._ppdCache?.active_profile || 'balanced';
        this._ppdIcon.icon_name = this._powerProfileIconName(active);
    }

    _rebuildPowerProfileMenu(menu) {
        menu.removeAll();
        const st = this._ppdCache;
        const active = st?.active_profile || 'balanced';
        const available = Boolean(st?.available);
        const preferredOrder = ['performance', 'balanced', 'power-saver'];
        const rawProfiles = (st?.profiles && st.profiles.length > 0)
            ? st.profiles
            : preferredOrder;
        const profiles = [...rawProfiles].sort((a, b) => {
            const ia = preferredOrder.indexOf(a);
            const ib = preferredOrder.indexOf(b);
            return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });

        const hdr = new PopupMenu.PopupMenuItem('Power Mode', {reactive: false, can_focus: false});
        hdr.label.add_style_class_name('top-menubar-section-header');
        menu.addMenuItem(hdr);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const labels = {
            'performance': 'Performance',
            'balanced': 'Balanced',
            'power-saver': 'Power Saver',
        };

        for (const prof of profiles) {
            const label = labels[prof] || prof;
            const mi = this._makeIconMenuItem(
                label,
                this._powerProfileIconName(prof),
                'power-profile-balanced-symbolic',
                () => {
                    this._callDaemonArgs('SetPowerProfile', '(s)', [prof], ok => {
                        if (ok) {
                            if (this._ppdCache)
                                this._ppdCache.active_profile = prof;
                            this._updatePowerProfileIcon();
                        }
                        this._refreshPowerProfileState();
                    });
                }
            );
            mi.setOrnament(prof === active ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
            mi.setSensitive(available);
            menu.addMenuItem(mi);
        }

        if (st?.performance_degraded) {
            const note = new PopupMenu.PopupMenuItem('Degraded: ' + st.performance_degraded, {reactive: false});
            note.setSensitive(false);
            menu.addMenuItem(note);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addMenuItem(this._makeIconMenuItem(
            'Power Settings…',
            'preferences-system-symbolic',
            'emblem-system-symbolic',
            () => this._launchSettings('power')
        ));
    }

    // --- 5. Standalone Light / Dark / Night Display Mode Menu ---

    _enableDisplayModeButton() {
        const btn = new PanelMenu.Button(0.0, 'Display Mode', false);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Display Mode';

        const icon = new St.Icon({
            icon_name: 'weather-clear-night-symbolic',
            style_class: 'system-status-icon',
        });
        btn.add_child(icon);

        this._alignRightUnderButton(btn.menu, btn);
        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._rebuildDisplayModeMenu(btn.menu);
        });

        this._rebuildDisplayModeMenu(btn.menu);
        Main.panel.addToStatusArea('top-menubar-display-mode', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._displayBtn = btn;
        this._displayIcon = icon;
        this._updateDisplayModeUi();
    }

    // --- 2.2-5: top bar, panel menus and Ubuntu Dock follow GNOME Light/Dark ---
    // Ubuntu's GNOME Shell picks its stylesheet from org.gnome.shell.ubuntu
    // color-scheme (shellColorScheme), not from the desktop color-scheme, so the
    // panel, menus and dock stayed on Yaru's dark stylesheet. Mirror the desktop
    // scheme into the Ubuntu key, and add ammonite-light-mode to Main.uiGroup in
    // Light mode so stylesheet.css can also force the light look.
    _syncLightDarkUi() {
        let scheme = 'default';
        try {
            scheme = this._ifaceSettings?.get_string('color-scheme') ?? 'default';
        } catch (_e) {}
        const dark = scheme === 'prefer-dark';
        if (dark)
            Main.uiGroup.remove_style_class_name('ammonite-light-mode');
        else if (!Main.uiGroup.has_style_class_name('ammonite-light-mode'))
            Main.uiGroup.add_style_class_name('ammonite-light-mode');
        try {
            if (this._ubuntuShellSettings === undefined) {
                const src = Gio.SettingsSchemaSource.get_default();
                this._ubuntuShellSettings = src?.lookup('org.gnome.shell.ubuntu', true)
                    ? new Gio.Settings({schema_id: 'org.gnome.shell.ubuntu'}) : null;
            }
            const want = dark ? 'prefer-dark' : 'prefer-light';
            if (this._ubuntuShellSettings && this._ubuntuShellSettings.get_string('color-scheme') !== want)
                this._ubuntuShellSettings.set_string('color-scheme', want);
        } catch (e) {
            console.warn('top-menubar: shell color-scheme sync failed: ' + e.message);
        }
        this._syncGtkTheme(dark);
    }

    // GTK3 apps and Qt (gtk3 platform theme) follow gtk-theme, so pair it with
    // the scheme: <base> <-> <base>-dark, only when the target theme exists.
    _syncGtkTheme(dark) {
        try {
            const cur = this._ifaceSettings?.get_string('gtk-theme');
            if (!cur)
                return;
            const exists = name => [GLib.build_filenamev([GLib.get_user_data_dir(), 'themes', name]),
                GLib.build_filenamev([GLib.get_home_dir(), '.themes', name]),
                '/usr/share/themes/' + name].some(p => GLib.file_test(p, GLib.FileTest.IS_DIR));
            let want = cur;
            if (dark && !cur.endsWith('-dark') && exists(cur + '-dark'))
                want = cur + '-dark';
            else if (!dark && cur.endsWith('-dark')) {
                const base = cur.slice(0, -'-dark'.length);
                if (exists(base))
                    want = base;
            }
            if (want !== cur)
                this._ifaceSettings.set_string('gtk-theme', want);
        } catch (e) {
            console.warn('top-menubar: gtk-theme sync failed: ' + e.message);
        }
    }

    _currentDisplayMode() {
        const nightLight = this._colorSettings?.get_boolean('night-light-enabled') ?? false;
        if (nightLight)
            return 'night';
        const scheme = this._ifaceSettings?.get_string('color-scheme') ?? 'default';
        return scheme === 'prefer-dark' ? 'dark' : 'light';
    }

    _setDisplayMode(mode) {
        try {
            if (mode === 'light') {
                this._ifaceSettings?.set_string('color-scheme', 'default');
                this._colorSettings?.set_boolean('night-light-enabled', false);
            } else if (mode === 'dark') {
                this._ifaceSettings?.set_string('color-scheme', 'prefer-dark');
                this._colorSettings?.set_boolean('night-light-enabled', false);
            } else if (mode === 'night') {
                this._ifaceSettings?.set_string('color-scheme', 'prefer-dark');
                this._colorSettings?.set_boolean('night-light-enabled', true);
            }
        } catch (e) {
            console.warn('top-menubar: failed to set display mode ' + mode + ': ' + e.message);
            this._callDaemonArgs('SetDisplayMode', '(s)', [mode]);
        }
        this._updateDisplayModeUi();
    }

    _updateDisplayModeUi() {
        if (!this._displayIcon)
            return;
        const mode = this._currentDisplayMode();
        if (mode === 'night')
            this._displayIcon.icon_name = 'night-light-symbolic';
        else if (mode === 'dark')
            this._displayIcon.icon_name = 'weather-clear-night-symbolic';
        else
            this._displayIcon.icon_name = 'weather-clear-symbolic';
    }

    _rebuildDisplayModeMenu(menu) {
        menu.removeAll();
        const current = this._currentDisplayMode();

        const hdr = new PopupMenu.PopupMenuItem('Display Mode', {reactive: false, can_focus: false});
        hdr.label.add_style_class_name('top-menubar-section-header');
        menu.addMenuItem(hdr);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const modes = [
            {id: 'light', label: 'Light', icon: 'weather-clear-symbolic'},
            {id: 'dark', label: 'Dark', icon: 'weather-clear-night-symbolic'},
            {id: 'night', label: 'Night (Night Light)', icon: 'night-light-symbolic'},
        ];
        for (const m of modes) {
            const mi = this._makeIconMenuItem(
                m.label,
                m.icon,
                'weather-clear-symbolic',
                () => this._setDisplayMode(m.id)
            );
            mi.setOrnament(m.id === current ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
            menu.addMenuItem(mi);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addMenuItem(this._makeIconMenuItem(
            'Display Settings…',
            'preferences-system-symbolic',
            'emblem-system-symbolic',
            () => this._launchSettings('display')
        ));
    }

    // --- 6. Expanded Power Menu (flush 0px right edge) ---

    _isDndEnabled() {
        if (!this._notifSettings)
            return false;
        return !this._notifSettings.get_boolean('show-banners');
    }

    _setDndEnabled(enabled) {
        try {
            this._notifSettings?.set_boolean('show-banners', !enabled);
        } catch (e) {
            this._callDaemonArgs('SetDnd', '(b)', [enabled]);
        }
    }

    _updateDndUi() {
        if (this._dndSwitchItem)
            this._dndSwitchItem.setToggleState(this._isDndEnabled());
    }

    _populateWakeSubmenu(wakeSub) {
        if (!wakeSub || !wakeSub.menu)
            return;
        wakeSub.menu.removeAll();
        const hosts = this._wakeHostsCache;
        if (hosts === null || hosts === undefined) {
            const loading = new PopupMenu.PopupMenuItem('Loading local hosts…');
            loading.setSensitive(false);
            wakeSub.menu.addMenuItem(loading);
            return;
        }
        if (hosts.length === 0) {
            const empty = new PopupMenu.PopupMenuItem('No local SSH hosts');
            empty.setSensitive(false);
            wakeSub.menu.addMenuItem(empty);
            return;
        }
        for (const h of hosts) {
            if (h.mac) {
                const label = (h.ip ? (h.name + ' (' + h.ip + ')') : h.name) + (h.warning ? ' — hardware changed' : '');
                const mi = this._makeIconMenuItem(
                    label,
                    'network-wired-symbolic',
                    'computer-symbolic',
                    () => {
                        this._callDaemonJsonArgs('WakeHost', '(s)', [h.id], res => {
                            if (res && res.ok)
                                Main.notify('Wake-on-LAN', res.message || ('Wake packets sent to ' + h.name));
                            else
                                Main.notifyError('Wake-on-LAN', (res && res.message) || ('Failed to wake ' + h.name));
                        });
                    }
                );
                wakeSub.menu.addMenuItem(mi);
            } else {
                const mi = this._makeIconMenuItem(
                    h.name + ' (MAC unknown)',
                    'network-wired-offline-symbolic',
                    'network-wired-symbolic',
                    () => {}
                );
                mi.setSensitive(false);
                wakeSub.menu.addMenuItem(mi);
            }
        }
    }

    _enablePowerButton() {
        if (this._powerBtn)
            return;
        const btn = new PanelMenu.Button(0.0, 'Power', false);
        btn.add_style_class_name('top-menubar-right-btn');
        btn.add_style_class_name('top-menubar-power-btn');
        btn.accessible_role = Atk.Role.MENU;
        btn.accessible_name = 'Power';
        btn.add_child(new St.Icon({
            icon_name: 'system-shutdown-symbolic',
            style_class: 'system-status-icon',
        }));

        btn.menu.actor.add_style_class_name('top-menubar-power-menu');
        ensureFlyoutController(btn.menu);
        this._wakeHostsCache = this._wakeHostsCache ?? null;
        this._wakeSubItem = null;
        const rebuild = () => {
            btn.menu.removeAll();
            this._dndSwitchItem = null;
            this._wakeSubItem = null;
            const actions = SystemActions.getDefault();

            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Settings',
                'preferences-system-symbolic',
                'emblem-system-symbolic',
                () => this._launchSettings()
            ));
            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Lock',
                'system-lock-screen-symbolic',
                'changes-prevent-symbolic',
                () => {
                    try {
                        if (Main.screenShield?.lock)
                            Main.screenShield.lock(true);
                        else
                            actions.activateLockScreen();
                    } catch (e) {
                        console.warn('top-menubar: Lock failed: ' + e.message);
                    }
                }
            ));
            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Screenshot',
                'camera-photo-symbolic',
                'applets-screenshooter-symbolic',
                () => {
                    try {
                        Main.screenshotUI?.open();
                    } catch (e) {
                        console.warn('top-menubar: Screenshot failed: ' + e.message);
                    }
                }
            ));

            const dndItem = new PopupMenu.PopupSwitchMenuItem('Do Not Disturb', this._isDndEnabled());
            dndItem.connect('toggled', (_item, state) => this._setDndEnabled(state));
            this._dndSwitchItem = dndItem;
            btn.menu.addMenuItem(dndItem);

            btn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            const wakeSub = new FlyoutSubMenuItem('Wake', true);
            wakeSub.icon.icon_name = 'network-wired-symbolic';
            this._populateWakeSubmenu(wakeSub);
            btn.menu.addMenuItem(wakeSub);
            this._wakeSubItem = wakeSub;

            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Suspend',
                'media-playback-pause-symbolic',
                'weather-clear-night-symbolic',
                () => actions.activateSuspend()
            ));
            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Log Out',
                'system-log-out-symbolic',
                'application-exit-symbolic',
                () => actions.activateLogout()
            ));
            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Restart',
                'system-reboot-symbolic',
                'view-refresh-symbolic',
                () => actions.activateRestart()
            ));

            // Power Off separated by a divider line
            btn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            btn.menu.addMenuItem(this._makeIconMenuItem(
                'Power Off',
                'system-shutdown-symbolic',
                'system-shutdown-symbolic',
                () => actions.activatePowerOff()
            ));
            bindFlyoutSiblingHover(btn.menu);
        };

        btn.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                rebuild();
                this._callDaemonJson('GetWakeHosts', hosts => {
                    this._wakeHostsCache = Array.isArray(hosts) ? hosts : [];
                    if (btn.menu.isOpen && this._wakeSubItem)
                        this._populateWakeSubmenu(this._wakeSubItem);
                });
            }
        });
        rebuild();
        this._pinEdge(btn.menu, btn, 'right');
        Main.panel.addToStatusArea('top-menubar-power', btn,
            Main.panel._rightBox.get_n_children(), 'right');
        this._powerBtn = btn;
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
            this._bindMenubarMenuActors?.();
            this._buttons.push(button);
        }
    }

    // 2.2-2: register every FlyoutSubMenuItem of a top-level menu with its
    // controller and bind hover on plain rows (recursing into flyouts).
    _setupFlyouts(menu) {
        const ctl = ensureFlyoutController(menu);
        ctl._flyouts.clear();
        const walk = m => {
            bindFlyoutSiblingHover(m);
            for (const item of m._getMenuItems()) {
                if (item.isFlyoutItem) {
                    ctl.register(item);
                    walk(item.menu);
                }
            }
        };
        walk(menu);
        for (const item of ctl._flyouts) {
            const actor = item.menu.actor;
            if (!item.menu.isOpen && actor.get_parent() && !actor.visible)
                preallocateHiddenFlyout(actor);
        }
    }

    _fill(menu, model) {
        menu.removeAll();
        this._fillSection(menu, model, true);
        this._setupFlyouts(menu);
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
                const item = new FlyoutSubMenuItem(label);
                item.accessible_role = Atk.Role.MENU;
                item.accessible_name = label;
                this._fillSection(item.menu, sub, true);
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


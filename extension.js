import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {
    LitraDevice, findDevice, MIN_TEMPERATURE, MAX_TEMPERATURE,
} from './litra.js';

const ICON_NAME = 'display-brightness-symbolic';
// udev applies the user ACL shortly after the hidraw node appears
const OPEN_RETRY_DELAY_MS = 500;
const OPEN_RETRIES = 6;
const MAX_RECONNECTS = 3;
const EXTERNAL_REFRESH_DELAY_MS = 300;

const SliderItem = GObject.registerClass(
class SliderItem extends PopupMenu.PopupBaseMenuItem {
    _init(iconName, accessibleName) {
        super._init({activate: false});

        this.add_child(new St.Icon({
            icon_name: iconName,
            style_class: 'popup-menu-icon',
        }));

        this.slider = new Slider(0);
        this.slider.accessible_name = accessibleName;
        this.add_child(new St.Bin({
            style_class: 'slider-bin',
            child: this.slider,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this.label = new St.Label({
            style_class: 'litra-slider-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label);
    }

    setValue(value) {
        this._blockUpdate = true;
        this.slider.value = value;
        this._blockUpdate = false;
    }

    onChange(callback) {
        this.slider.connect('notify::value', () => {
            if (!this._blockUpdate)
                callback(this.slider.value);
        });
    }
});

const LitraToggle = GObject.registerClass(
class LitraToggle extends QuickMenuToggle {
    _init() {
        super._init({
            title: 'Litra',
            iconName: ICON_NAME,
            toggleMode: false,
        });

        this._device = null;

        this.menu.setHeader(ICON_NAME, 'Litra');

        this._brightnessItem = new SliderItem(ICON_NAME, 'Brightness');
        this._brightnessItem.onChange(value => {
            if (!this._device)
                return;
            const {minBrightness, maxBrightness} = this._device.model;
            this._device.setBrightness(minBrightness + value * (maxBrightness - minBrightness))
                .catch(logError);
        });
        this.menu.addMenuItem(this._brightnessItem);

        this._temperatureItem = new SliderItem('weather-clear-symbolic', 'Color temperature');
        this._temperatureItem.onChange(value => {
            this._device?.setTemperature(
                MIN_TEMPERATURE + value * (MAX_TEMPERATURE - MIN_TEMPERATURE))
                .catch(logError);
        });
        this.menu.addMenuItem(this._temperatureItem);

        this.connect('clicked', () => {
            this._device?.setPower(!this._device.power).catch(logError);
        });

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._device?.refresh().catch(logError);
        });
    }

    setDevice(device) {
        this._device = device;
        this.visible = !!device;
        if (!device)
            return;

        this.title = device.name;
        this.menu.setHeader(ICON_NAME, device.name);
        this.sync();
    }

    sync() {
        const device = this._device;
        if (!device)
            return;

        const {minBrightness, maxBrightness} = device.model;
        this.checked = device.power;
        this.subtitle = device.power
            ? `${device.brightness} lm · ${device.temperature} K`
            : 'Off';

        this._brightnessItem.setValue(
            (device.brightness - minBrightness) / (maxBrightness - minBrightness));
        this._brightnessItem.label.text = `${device.brightness} lm`;

        this._temperatureItem.setValue(
            (device.temperature - MIN_TEMPERATURE) / (MAX_TEMPERATURE - MIN_TEMPERATURE));
        this._temperatureItem.label.text = `${device.temperature} K`;
    }
});

const LitraIndicator = GObject.registerClass(
class LitraIndicator extends SystemIndicator {
    _init() {
        super._init();

        this._indicator = this._addIndicator();
        this._indicator.icon_name = ICON_NAME;
        this._indicator.visible = false;

        this._toggle = new LitraToggle();
        this._toggle.visible = false;
        this.quickSettingsItems.push(this._toggle);

        this._device = null;
        this._failures = 0;
        this._retrySourceId = 0;
        this._refreshSourceId = 0;

        // hidraw nodes come and go with hotplug and suspend; watch /dev rather
        // than polling sysfs
        this._devMonitor = Gio.File.new_for_path('/dev')
            .monitor_directory(Gio.FileMonitorFlags.NONE, null);
        this._devMonitor.connect('changed', (_monitor, file) => {
            if (!this._device && file.get_basename().startsWith('hidraw'))
                this._connect(OPEN_RETRIES);
        });

        this._connect(OPEN_RETRIES);
    }

    _connect(retries) {
        this._clearRetry();
        if (this._device)
            return;

        const found = findDevice();
        if (!found) {
            this._setDevice(null);
            return;
        }

        try {
            this._setDevice(new LitraDevice(found.path, found.model));
        } catch (e) {
            if (retries > 0) {
                this._retrySourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                    OPEN_RETRY_DELAY_MS, () => {
                        this._retrySourceId = 0;
                        this._connect(retries - 1);
                        return GLib.SOURCE_REMOVE;
                    });
            } else {
                console.warn(`Litra: cannot open ${found.path}: ${e.message}`);
            }
        }
    }

    _setDevice(device) {
        this._device = device;
        this._toggle.setDevice(device);
        this._sync();
        if (!device)
            return;

        device.connect('changed', () => this._sync());
        device.connect('external-change', () => this._scheduleRefresh());
        device.connect('disconnected', () => {
            device.disconnectAll();
            this._setDevice(null);
            // a reset (e.g. after resume) can reuse the same node without a
            // /dev event, so try again after a moment, but give up on a device
            // that keeps failing and wait for the next /dev event instead
            if (++this._failures > MAX_RECONNECTS)
                return;
            this._retrySourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                OPEN_RETRY_DELAY_MS, () => {
                    this._retrySourceId = 0;
                    this._connect(0);
                    return GLib.SOURCE_REMOVE;
                });
        });
        device.refresh().then(() => {
            this._failures = 0;
        }).catch(logError);
    }

    _sync() {
        this._indicator.visible = !!this._device?.power;
        this._toggle.sync();
    }

    _scheduleRefresh() {
        if (this._refreshSourceId)
            return;

        this._refreshSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            EXTERNAL_REFRESH_DELAY_MS, () => {
                this._refreshSourceId = 0;
                this._device?.refresh().catch(logError);
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearRetry() {
        if (this._retrySourceId) {
            GLib.source_remove(this._retrySourceId);
            this._retrySourceId = 0;
        }
    }

    destroy() {
        this._clearRetry();
        if (this._refreshSourceId) {
            GLib.source_remove(this._refreshSourceId);
            this._refreshSourceId = 0;
        }
        this._devMonitor.cancel();
        this._device?.disconnectAll();
        this._device?.destroy();
        this._device = null;
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class LitraExtension extends Extension {
    enable() {
        this._indicator = new LitraIndicator();
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator.destroy();
        this._indicator = null;
    }
}

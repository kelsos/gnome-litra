// HID++ style protocol spoken by the Logitech Litra Glow / Beam over hidraw.
// Every command is a 20 byte report starting with 0x11 0xff 0x04 <cmd>, and the
// device answers every command with a report that echoes <cmd> in byte 3.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const VENDOR_ID = 0x046d;
const REPORT_SIZE = 20;
const REPLY_TIMEOUT_MS = 1000;

export const MIN_TEMPERATURE = 2700;
export const MAX_TEMPERATURE = 6500;
export const TEMPERATURE_STEP = 100;

const MODELS = new Map([
    [0xc900, {name: 'Litra Glow', minBrightness: 20, maxBrightness: 250}],
    [0xc901, {name: 'Litra Beam', minBrightness: 30, maxBrightness: 400}],
]);

const Cmd = {
    GET_POWER: 0x01,
    SET_POWER: 0x1c,
    GET_BRIGHTNESS: 0x31,
    SET_BRIGHTNESS: 0x4c,
    GET_TEMPERATURE: 0x81,
    SET_TEMPERATURE: 0x9c,
};

function readText(path) {
    try {
        const [, contents] = GLib.file_get_contents(path);
        return new TextDecoder().decode(contents);
    } catch {
        return null;
    }
}

/**
 * Scans /sys/class/hidraw for a supported Litra.
 *
 * @returns {{path: string, model: object}|null}
 */
export function findDevice() {
    const dir = Gio.File.new_for_path('/sys/class/hidraw');
    let children;
    try {
        children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return null;
    }

    let info;
    while ((info = children.next_file(null))) {
        const name = info.get_name();
        const uevent = readText(`/sys/class/hidraw/${name}/device/uevent`);
        // HID_ID=<bus>:<vendor>:<product>, all hex
        const match = uevent?.match(/^HID_ID=([0-9A-F]+):([0-9A-F]+):([0-9A-F]+)$/mi);
        if (!match)
            continue;

        const vendor = parseInt(match[2], 16);
        const model = MODELS.get(parseInt(match[3], 16));
        if (vendor === VENDOR_ID && model) {
            children.close(null);
            return {path: `/dev/${name}`, model};
        }
    }
    children.close(null);
    return null;
}

/**
 * An open connection to a Litra.
 *
 * Signals:
 *  - 'changed': the cached state (power, brightness, temperature) changed
 *  - 'external-change': the device sent a report nobody asked for, which
 *    happens when the physical buttons are used
 *  - 'disconnected': the device went away or stopped answering
 */
export class LitraDevice extends EventEmitter {
    constructor(path, model) {
        super();
        this.path = path;
        this.model = model;

        this.power = false;
        this.brightness = model.minBrightness;
        this.temperature = MAX_TEMPERATURE;

        this._queue = [];
        this._inflight = null;
        this._timeoutId = 0;
        this._setSerial = 0;
        this._cancellable = new Gio.Cancellable();

        this._stream = Gio.File.new_for_path(path).open_readwrite(null);
        this._input = this._stream.get_input_stream();
        this._output = this._stream.get_output_stream();
        this._readLoop();
    }

    get name() {
        return this.model.name;
    }

    async refresh() {
        const serial = this._setSerial;
        const [power, brightness, temperature] = await Promise.all([
            this._request(Cmd.GET_POWER),
            this._request(Cmd.GET_BRIGHTNESS),
            this._request(Cmd.GET_TEMPERATURE),
        ]);
        // a set issued meanwhile is newer than what we read; keep it
        if (serial !== this._setSerial)
            return;
        this.power = power[4] === 1;
        this.brightness = (brightness[4] << 8) | brightness[5];
        this.temperature = (temperature[4] << 8) | temperature[5];
        this.emit('changed');
    }

    setPower(on) {
        this._setSerial++;
        this.power = on;
        this.emit('changed');
        return this._request(Cmd.SET_POWER, () => [this.power ? 1 : 0]);
    }

    setBrightness(lumen) {
        this._setSerial++;
        const {minBrightness, maxBrightness} = this.model;
        this.brightness = Math.round(Math.min(Math.max(lumen, minBrightness), maxBrightness));
        this.emit('changed');
        return this._request(Cmd.SET_BRIGHTNESS,
            () => [this.brightness >> 8, this.brightness & 0xff]);
    }

    setTemperature(kelvin) {
        this._setSerial++;
        const clamped = Math.min(Math.max(kelvin, MIN_TEMPERATURE), MAX_TEMPERATURE);
        this.temperature = Math.round(clamped / TEMPERATURE_STEP) * TEMPERATURE_STEP;
        this.emit('changed');
        return this._request(Cmd.SET_TEMPERATURE,
            () => [this.temperature >> 8, this.temperature & 0xff]);
    }

    destroy() {
        if (this._cancellable.is_cancelled())
            return;

        this._cancellable.cancel();
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        const error = new Error('Device closed');
        for (const req of [this._inflight, ...this._queue].filter(Boolean))
            req.reject(error);
        this._inflight = null;
        this._queue = [];
        try {
            this._stream.close(null);
        } catch {}
    }

    /**
     * Queues a command and resolves with the device's reply.
     *
     * `args` is a function evaluated when the command is actually written, so
     * a burst of slider updates collapses into one write of the latest value
     * while an identical set command is still waiting in the queue.
     */
    _request(cmd, args = () => []) {
        if (this._cancellable.is_cancelled())
            return Promise.reject(new Error('Device closed'));

        const pending = this._queue.find(req => req.cmd === cmd);
        if (pending)
            return pending.promise;

        const req = {cmd, args};
        req.promise = new Promise((resolve, reject) => {
            req.resolve = resolve;
            req.reject = reject;
        });
        this._queue.push(req);
        this._pump();
        return req.promise;
    }

    _pump() {
        if (this._inflight || this._queue.length === 0)
            return;

        const req = this._inflight = this._queue.shift();
        const report = new Uint8Array(REPORT_SIZE);
        report.set([0x11, 0xff, 0x04, req.cmd, ...req.args()]);

        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPLY_TIMEOUT_MS, () => {
            this._timeoutId = 0;
            this._fail(new Error(`No reply to command 0x${req.cmd.toString(16)}`));
            return GLib.SOURCE_REMOVE;
        });

        // write_all_async() with a plain Uint8Array writes garbage under GJS
        // because the buffer is not kept alive for the worker thread, so hand
        // over a refcounted GBytes instead
        this._output.write_bytes_async(new GLib.Bytes(report), GLib.PRIORITY_DEFAULT,
            this._cancellable, (stream, res) => {
                try {
                    stream.write_bytes_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._fail(e);
                }
            });
    }

    _readLoop() {
        this._input.read_bytes_async(REPORT_SIZE, GLib.PRIORITY_DEFAULT, this._cancellable,
            (stream, res) => {
                let data;
                try {
                    data = stream.read_bytes_finish(res).toArray();
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        this._fail(e);
                    return;
                }
                if (data.length === 0) {
                    this._fail(new Error('Device closed the connection'));
                    return;
                }
                this._onReport(data);
                this._readLoop();
            });
    }

    _onReport(data) {
        const req = this._inflight;
        if (req && data[0] === 0x11 && data[3] === req.cmd) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
            this._inflight = null;
            req.resolve(data);
            this._pump();
            return;
        }
        this.emit('external-change');
    }

    _fail(error) {
        if (this._cancellable.is_cancelled())
            return;

        console.warn(`Litra: ${this.path}: ${error.message}`);
        this.destroy();
        this.emit('disconnected');
    }
}

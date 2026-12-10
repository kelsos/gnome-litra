# AGENTS.md

GNOME Shell extension (`litra@kelsos.github.io`) that controls a Logitech Litra
Glow or Beam from Quick Settings. Plain GJS ES modules, no build step, no npm.

## Layout

- `extension.js`: UI. `LitraExtension` adds a `LitraIndicator` (panel icon +
  hotplug handling) that owns a `LitraToggle` (Quick Settings toggle with
  brightness and temperature sliders).
- `litra.js`: device layer. `findDevice()` scans `/sys/class/hidraw` for a
  supported vendor/product id; `LitraDevice` opens `/dev/hidrawN` and speaks the
  protocol documented in `README.md`.
- `metadata.json`: supported `shell-version` list. Add new GNOME releases here
  after testing on them.
- `stylesheet.css`: loaded automatically by the shell.

## How the device layer works

- One command in flight at a time. `_request()` queues commands; a queued set
  command of the same type is reused, and its `args` closure reads the latest
  value when written, so slider drags collapse into one write.
- Replies are matched on byte 3 (the command). Any other report counts as an
  `external-change` (physical buttons) and triggers a debounced `refresh()`.
- A missing reply or I/O error calls `_fail()`, which destroys the device and
  emits `disconnected`. The indicator retries a few times, then waits for the
  next `/dev` change.
- Write with `write_bytes_async(GLib.Bytes)`, not `write_all_async(Uint8Array)`:
  the latter sends garbage under GJS (see the comment in `_pump()`).

## Conventions

- Follow GNOME Shell's JS style: 4 space indent, single quotes, trailing
  commas, `{a, b}` object spacing, braces omitted on single-line `if` bodies.
- Every `GLib.timeout_add` source id is stored and removed in `destroy()`, and
  every signal handler is disconnected, so disable/enable leaves nothing behind.
- Do not create objects or connect signals at module scope; do it in
  `enable()` and undo all of it in `disable()`.
- Log through `console.warn`/`logError`, prefixed with `Litra:` where it is a
  message of our own.
- No external binaries, daemons or subprocesses.

## Testing

There is no automated test suite; the extension needs a real shell and device.

```sh
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/litra@kelsos.github.io
dbus-run-session -- gnome-shell --devkit --wayland
journalctl --user -f -o cat /usr/bin/gnome-shell   # logs
```

Check: toggle on/off, both sliders, physical buttons updating the UI, unplug
and replug, suspend and resume, and disabling the extension without errors.

## Commits

Use conventional commits (`fix: ...`, `feat: ...`). The extension is for
personal use and is not published to extensions.gnome.org.

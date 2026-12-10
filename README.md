# Litra

GNOME Shell extension that adds a Quick Settings toggle for the Logitech Litra
Glow (and Litra Beam): click to switch the light on and off, open the menu for
brightness and color temperature sliders. A panel icon shows while the light is on.

It talks to the light directly over `/dev/hidraw*`, so there is no helper
binary or daemon.

## Requirements

- GNOME Shell 46 to 51
- Read/write access to the Litra's hidraw node. Recent systemd grants the
  seat user an ACL automatically (`getfacl /dev/hidrawN` shows your user). If
  it does not, add a udev rule:

  ```
  # /etc/udev/rules.d/70-litra.rules
  SUBSYSTEM=="hidraw", ATTRS{idVendor}=="046d", ATTRS{idProduct}=="c900|c901", TAG+="uaccess"
  ```

## Install

```sh
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/litra@kelsos.github.io
```

Log out and back in (Wayland), then `gnome-extensions enable litra@kelsos.github.io`.

To try changes without logging out, run a nested shell:

```sh
dbus-run-session -- gnome-shell --devkit --wayland
```

To build a zip for extensions.gnome.org:

```sh
gnome-extensions pack --force --extra-source=litra.js --extra-source=LICENSE
```

## Protocol

20 byte output reports of the form `11 ff 04 <cmd> <args...>`, zero padded. The
device answers every command with a report echoing `<cmd>` in byte 3.

| cmd    | meaning          | args / reply                        |
|--------|------------------|-------------------------------------|
| `0x01` | get power        | reply byte 4: `1` on, `0` off        |
| `0x1c` | set power        | `01` on, `00` off                    |
| `0x31` | get brightness   | reply bytes 4-5: lumen, big endian   |
| `0x4c` | set brightness   | lumen, big endian (Glow 20-250, Beam 30-400) |
| `0x81` | get temperature  | reply bytes 4-5: kelvin, big endian  |
| `0x9c` | set temperature  | kelvin, big endian (2700-6500)       |

## License

[MIT](LICENSE)

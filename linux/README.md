# P-Touch Label Studio for Linux

A small Node.js service for a Linux computer with a Brother **PT-P710BT** or
**PT-D610BT** on a USB cable. It serves the label editor to any browser on
the network and prints its labels on the printer. The page prints through
the service, as it does through the pico2w device: no WebUSB, no driver, and
no setup in the browser.

The service reaches the printer through the kernel's USB printer driver,
`usblp`, at `/dev/usb/lpN`, with the same protocol code as the page
(`src/printer.ts`).

## What it needs

- Linux with the `usblp` driver (it is loaded when the printer is plugged in).
- Node.js 20 or later. On Debian and Ubuntu: `sudo apt install nodejs`.
- No npm packages: the build is one file.
- Read and write access to `/dev/usb/lpN`. These are group `lp` on Debian,
  so the service runs in that group.

## Building

On any computer with the project's packages installed (`npm install`):

```sh
npm run build:linux
```

This makes `dist/index.html` (the page) and `dist/linux/server.mjs` (the
service). Copy the `dist` folder to the Linux computer.

## Trying it

```sh
node dist/linux/server.mjs --port 8080
```

Then open `http://<hostname>.local:8080` from a browser on the network. The
user running it must be in the `lp` group (`sudo usermod -aG lp $USER`, then
log in again).

Options:

| Option | Default |
|---|---|
| `--port N` | 8080 |
| `--host ADDRESS` | all addresses |
| `--device PATH` | the first PT-P710BT or PT-D610BT under `/dev/usb` |
| `--page PATH` | `index.html` in the folder above the service's |

## Installing as a service

```sh
sudo mkdir -p /opt/ptouch-label-studio
sudo cp -r dist/. /opt/ptouch-label-studio/
sudo cp linux/ptouch-label-studio.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ptouch-label-studio
journalctl -u ptouch-label-studio -f
```

The unit runs the service as a dynamic user (`DynamicUser=yes`): systemd makes
a system user for each run, in the `lp` group, with no home, no login and no
files it can write. To update, copy a new `dist` folder over the old one and
restart the service.

## How it behaves

- It looks for the printer every 2 seconds (in sysfs, without talking to the
  printer) and reads its status when it appears. The printer turns itself off
  when idle, and its `/dev/usb/lpN` goes away; the page then shows the last
  status read.
- The status is read again when someone looks: the page asks for it when it
  loads and when it is shown or focused again (so a cassette changed in the
  meantime shows up), and with its refresh button. It is also read before
  each print job. It is never read on a timer, so the printer can turn
  itself off.
- It opens the printer only for a status read or a print job, so other
  programs can use it in between. While another program has it open, the
  service reports it as in use.
- One job at a time, as on the pico2w device. A job is done when the printer
  has taken all of it, which can be before the label comes out.

## Notes

- The service has no login: anyone who can reach the port can print. Use
  `--host` to listen on one address only, or a firewall, if the network is
  not trusted.
- The README's udev rule for WebUSB (`TAG+="uaccess"`) is for a browser
  on the same computer. A browser holding the printer through WebUSB
  takes it away from `usblp`, and the service cannot reach it until the
  browser lets it go.
- If the printer stops taking data in the middle of a job (for example
  with the cover opened), the job waits until the printer is turned off,
  which ends it as failed.

# P-Touch Label Studio firmware

Firmware for the Waveshare RP2350B-Plus-W that serves P-Touch Label Studio
over Wi-Fi and prints on a Brother PT-P710BT or PT-D610BT. See
[plan.md](plan.md) for the design and the build order.

**Status:** steps 1 to 7 done and run on the board. The firmware joins the
configured Wi-Fi network and serves the label editor, or starts setup mode
with a configuration page. It pairs with a Bluetooth printer and prints the
editor's labels on it (tried with a PT-D610BT). Printing over a USB cable
(step 8) is dropped: Bluetooth is enough.

## Building

Needs the Pico SDK 2.1 or later, CMake 3.18 or later, Ninja, the Arm GNU
toolchain, and Node.js with the label editor's packages installed (`npm
install` in the parent folder).

```sh
export PICO_SDK_PATH=/path/to/pico-sdk
cmake -S . -B build -G Ninja
cmake --build build
```

The board header is in `boards/`; the build selects it by default.

The firmware build runs `npm run build` in the parent folder whenever the
label editor's sources change, and compiles the result, `dist/index.html`,
into the firmware gzipped. To use an existing `dist/index.html` without npm,
configure with `-DPTLS_BUILD_PAGE=OFF`.

## Tests

```sh
tests/run.sh
```

Builds `src/printer.c` with the computer's own C compiler and checks it
against the label editor's `src/printer.ts`: `tests/gen_vectors.ts` runs the
TypeScript with a fake printer that records every write, for labels on both
models, every tape width, copies, chain, cut and feed, and for each reason
printing is refused; the C code must give the same result and the same
writes, byte for byte. Needs Node.js 23.6 or later and a C compiler.

To work on the label editor's device mode without the board, run
`npm run dev:device` in the parent folder: the Vite dev server then answers
the device's API with a mock (`mock/device-api.ts`) that keeps the last label
it was sent.

## Flashing

Hold BOOT, press RESET (or plug in USB-C), release BOOT, then copy
`build/ptouch_label_studio.uf2` to the drive that appears. Or, with the
board in the same mode:

```sh
picotool load -x build/ptouch_label_studio.uf2
```

## Using it

**LED2**, the red LED next to the USB-C connector (GPIO23), shows the state:

| LED2 | Meaning |
|---|---|
| Fast blink, 5 a second | Starting: the 3-second BOOT window, then joining Wi-Fi (up to 3 tries of 10 seconds); later, the Wi-Fi connection has dropped and the device is rejoining |
| Fast blink that never ends | The radio did not start; the console says so |
| Slow blink, once a second | Setup mode: no network saved, the network could not be joined, or BOOT was pressed at start |
| On, steady | Joined to the Wi-Fi network |

A dropped connection shows within a second. The device tries to rejoin
after a minute, then every 30 seconds, and LED2 goes back to steady once it
is back. LED1, the radio's LED, is not used yet.

**First start, or no network in reach:** the device starts **setup mode**,
and LED2 blinks slowly.

1. Join the open Wi-Fi network `PTouch-Setup-XXXX` from a phone or computer.
   The configuration page usually opens by itself; if not, open
   `http://192.168.4.1/setup`.
2. Pick the network, enter its password, choose a device name, and press
   *Save and restart*. The printer can be paired now
   or later (below).
3. The device restarts and joins the network. LED2 stays on. Rejoin your own
   network and open `http://<device name>.local` (default
   `http://ptouch.local`) for the label editor, or
   `http://<device name>.local/setup` for the configuration page.

**Pairing a Bluetooth printer:** on the configuration page, turn the printer
on and press *Find printers*. The search takes about 15 seconds; only
PT-P710BT and PT-D610BT printers are listed. Press *Pair* next to yours. The
pairing is saved at once, and the device reads the printer's status: the
tape and any error show under *Paired printer*, and in the label editor.
*Read status* reads it again. The device connects to the printer when it
needs to, and disconnects after a minute idle so the printer can switch
itself off. *Forget* removes the pairing.

**Forcing setup mode:** press RESET, then press BOOT within 3 seconds; LED2
changes to a slow blink at once. (Holding BOOT *while* pressing RESET starts
the boot ROM's USB flashing mode instead.)

If the configured network is out of reach at start, the device starts setup
mode and restarts every 5 minutes to try the network again, unless someone is
connected to the setup network.

**Console:** the device waits 3 seconds at start; open the USB serial port
in that time to see the start-up messages, or press `i` later for the state; `r` restarts.

## What to check on the board

- **Step 1 checks**, now under `i`: the flash should show 16 MB; VSYS about
  4.8 V and USB power present on USB power. If the radio does not start, LED2
  keeps blinking fast and the console says so.
- **Setup mode:** the `PTouch-Setup-XXXX` network appears; joining it opens
  the configuration page (captive portal) on a phone; the page lists networks.
- **Saving:** the device restarts and joins; `http://ptouch.local` opens
  the label editor, and `/setup` the configuration page with a link back.
  The editor works for designing and saving PNGs; printing from it comes in
  step 5 (page) and step 7 (printing).
- **Wrong password:** the device comes back in setup mode and the page says
  the password was rejected.
- **Scan in setup mode:** *Scan* refreshes the list; the phone may lose the
  connection for a few seconds.
- **Bluetooth (step 6):** the console says `Bluetooth ready` at start.
  *Find printers* lists the printer when it is on; *Pair* pairs with it (on
  some printers, confirm on the printer); the tape, its colors and any error
  then show on the page and in the editor. Turn the printer off and press
  *Read status*: the page says it did not answer. Check that the web pages
  stay responsive during a search.

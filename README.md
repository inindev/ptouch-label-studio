# P-Touch Label Studio

A single web page that designs a label and prints it on a Brother **PT-P710BT**
or **PT-D610BT**, straight from the browser. Nothing needs to be installed on the computer.

- Connect over **USB** (WebUSB) or **Bluetooth** (Web Serial, Serial Port Profile).
- Or let a device serve the page and drive the printer, so any browser on the
  network can print: the [pico2w firmware](pico2w/README.md) (an RP2350
  board, printer on Bluetooth) or the [Linux service](linux/README.md)
  (printer on USB).
- The loaded tape is read from the printer: the canvas takes the tape's
  printable height and its colors. Without a printer, pick the tape width in
  the tape list.
- One canvas pixel is one printer dot (180 dpi). The preview is the exact
  black-and-white bitmap that is printed.
- Text (multiple lines, the common installed fonts, bold and italic) and images.
- The preview shows the whole strip that comes out of the printer: the blank
  leader (the tape between the cutter and the print head, about 20 mm), the
  padding, the content, and dotted lines where the tape is cut. With *Cut off
  the leader* (precut, on by default) the leader is cut away as waste.
- Padding before and after the content (7 mm each by default) is part of the
  printed image, so the preview length is the printed length; the printer's
  own margin is set to 1 dot.
- Copies and *Chain labels* (no feed or cut after the last label, so the tape
  stays in the printer for the next one). Copies print in one job; with *Cut
  off the leader* on, the printer cuts between them.
- Save the label as a PNG.

## Browser support

Chrome or Edge on the desktop. WebUSB and Web Serial need a secure context:
serve the page over `https://` or `http://localhost`.

## Connecting

**USB:** click *USB* and choose the printer.

- Linux: add a udev rule that matches the printer (USB vendor ID `04f9`,
  product ID `20af` for the PT-P710BT, `20e1` for the PT-D610BT) and sets
  `TAG+="uaccess"`, which lets the browser take the printer from `usblp`.
- Windows: the Windows printer driver keeps the browser out; the printer needs
  the WinUSB driver (for example with Zadig), which stops normal Windows printing to it.
- macOS: no setup expected.

**Bluetooth:** pair the printer in the system settings first, pick the model in
the model list next to the buttons, then click *Bluetooth* and choose the printer. A
Bluetooth serial port does not say which model it is, so the list must be set
by hand. Needs Chrome 117 or later.

## Editing

Drag items along or across the tape to move them in 1 mm steps: while
dragging, dashed amber lines show the gap to the nearest item on each side,
or to the start of the content (and, with a fixed length, its end). Moved
across the tape, an item shows the tape's centerline and its distance from it;
at 0 mm it is centered. Hold ⌘ (Ctrl on other systems)
to move without snapping, Shift to move only along or only across the tape.
Arrow keys move the selected item by 1 mm (Shift: 5 mm).

Text is centered by its capital letters: halfway between the top of the
capitals on the first line and the baseline of the last, whatever ascent the
font reports.

With more than one item, the selected one is outlined; Esc deselects and the
panel lists the items. The trash button deletes the selected item. ⌘Z undoes
and ⇧⌘Z redoes (Ctrl+Z and Ctrl+Y on other systems).

Text size: *Small*, *Medium* and *Max* keep text at half, three quarters or all
of the largest size that fits the tape, as the text changes; or set a size in
dots.

New text and images go 2 mm after the end of the content.

A new image is shrunk to the tape height if it is taller (never enlarged);
*Fit to tape* scales it to the tape height and centers it. *Invert* swaps
black and white.

With *Length fits content* the label ends at the last item; uncheck it to set
a fixed length. *Darkness* sets which gray levels print black.

Fonts: the *Font* list offers the common fonts found on this computer.

## Building

```sh
npm install
npm run dev      # live-reloading page on http://localhost:5173
npm run dev:device  # the same, with a mock of the pico2w device's web service
npm run build    # one self-contained file: dist/index.html
npm run build:linux  # the same, and the Linux service: dist/linux/server.mjs
```

## Files

| File | Purpose |
|---|---|
| `index.html` | page layout |
| `src/main.ts` | connection, status, properties panel, printing |
| `src/editor.ts` | label model, rendering to 1 bit, the zoomed editable view |
| `src/history.ts` | undo and redo |
| `src/icons.ts` | line icons used by the page |
| `src/fonts.ts` | font list: the common fonts that are installed |
| `src/printer.ts` | the two models, tape table, protocol commands |
| `src/device.ts` | printing through a device (pico2w or Linux), when it serves the page |
| `src/transport.ts` | WebUSB and Web Serial behind one interface |
| `src/web-apis.d.ts` | type declarations for WebUSB and Web Serial |
| `src/style.css` | styles |
| `api/types.ts` | the device API that the page uses, as both devices answer it |
| `api/router.ts` | that API over `node:http`, for the Linux service and the mock |
| `linux/` | the Linux service: serves the page, prints over USB |
| `pico2w/` | the firmware for the RP2350 board |

// Brother P-Touch raster protocol for the PT-P710BT and PT-D610BT.

import type { Transport } from './transport';

export const BROTHER_VID = 0x04f9;

export interface Model {
	name: string;
	pid: number;
	maxPx: number; // printhead pins
	dpi: number;
	packbits: boolean; // raster lines are sent PackBits-encoded
	p700Init: boolean; // raster mode is entered with ESC i a 1, which answers with a status
	infoCmd: boolean; // send print information (ESC i z) before the raster lines
	d460btMagic: boolean; // PT-D460BT family setup commands; chains with ESC i K
	hasPrecut: boolean; // supports auto cut (ESC i M)
	pinOffset: number;
	/** Tape between the cutter and the print head, in mm: it comes out blank
	    before every label, and precut cuts it off as waste. About 20 mm was
	    measured on the PT-P700; assumed the same here. */
	leaderMm: number;
	/** How much more blank tape the printer leaves before the print than the
	    label asks for, in mm; it leaves that much less after it. The label
	    editor moves this much blank space from the start of the label to its
	    end before printing (shiftStart). */
	startShiftMm: number;
}

export const MODELS: Model[] = [
	{
		name: 'PT-P710BT',
		pid: 0x20af,
		maxPx: 128,
		dpi: 180,
		packbits: true,
		p700Init: false,
		infoCmd: false,
		d460btMagic: false,
		hasPrecut: true,
		pinOffset: 0,
		leaderMm: 20,
		startShiftMm: 0, // not measured yet
	},
	{
		name: 'PT-D610BT',
		pid: 0x20e1,
		maxPx: 128,
		dpi: 180,
		packbits: false,
		p700Init: true,
		infoCmd: true,
		d460btMagic: true,
		hasPrecut: true,
		pinOffset: 0,
		leaderMm: 20,
		// measured with 7 mm of padding asked for at each end: 8.0 mm before
		// the text and 6.2 mm after it uncorrected, 7.5 and 7.0 mm with 0.85 mm
		// corrected; the two give 0.9 and 1.1 mm
		startShiftMm: 1.0,
	},
];

export const modelByPid = (pid: number) => MODELS.find((m) => m.pid === pid);

/** Printable height in dots at 180 dpi, by tape width in mm. */
export const TAPES: { mm: number; label: string; px: number }[] = [
	{ mm: 4, label: '3.5 mm', px: 24 },
	{ mm: 6, label: '6 mm', px: 32 },
	{ mm: 9, label: '9 mm', px: 52 },
	{ mm: 12, label: '12 mm', px: 76 },
	{ mm: 18, label: '18 mm', px: 120 },
	{ mm: 24, label: '24 mm', px: 128 },
];

export const tapeByMm = (mm: number) => TAPES.find((t) => t.mm === mm);

const MEDIA_TYPES: Record<number, string> = {
	0x00: 'No media',
	0x01: 'Laminated tape',
	0x03: 'Non-laminated tape',
	0x04: 'Fabric tape',
	0x11: 'Heat-shrink tube',
	0x13: 'Flexi tape',
	0x14: 'Flexible ID tape',
	0x15: 'Satin tape',
	0x17: 'Heat-shrink tube',
	0xff: 'Incompatible tape',
};

export const TAPE_COLORS: Record<number, [string, string]> = {
	// code: [name, CSS color for the preview]
	0x01: ['White', '#ffffff'],
	0x02: ['Other', '#e0e0e0'],
	0x03: ['Clear', '#eef3f6'],
	0x04: ['Red', '#d9342b'],
	0x05: ['Blue', '#2f6fce'],
	0x06: ['Yellow', '#f7d33a'],
	0x07: ['Green', '#3fa34d'],
	0x08: ['Black', '#1e1e1e'],
	0x09: ['Clear', '#eef3f6'],
	0x20: ['Matte White', '#f7f7f2'],
	0x21: ['Matte Clear', '#eef3f6'],
	0x22: ['Matte Silver', '#c0c3c6'],
	0x23: ['Satin Gold', '#d4b35a'],
	0x24: ['Satin Silver', '#c9cccf'],
	0x30: ['Blue', '#2f6fce'],
	0x31: ['Red', '#d9342b'],
	0x40: ['Fluorescent Orange', '#ff7a1a'],
	0x41: ['Fluorescent Yellow', '#e8ff3a'],
	0x50: ['Berry Pink', '#e0559a'],
	0x51: ['Light Gray', '#cfd2d4'],
	0x52: ['Lime Green', '#9ad13b'],
	0x60: ['Yellow', '#f7d33a'],
	0x61: ['Pink', '#f39ac0'],
	0x62: ['Blue', '#6fa8e8'],
	0x70: ['Heat-shrink Tube', '#1e1e1e'],
	0x71: ['Heat-shrink Tube white', '#ffffff'],
	0x90: ['White (Flex. ID)', '#ffffff'],
	0x91: ['Yellow (Flex. ID)', '#f7d33a'],
	0xf0: ['Cleaning', '#ffffff'],
	0xf1: ['Stencil', '#ffffff'],
};

export const TEXT_COLORS: Record<number, [string, string]> = {
	0x01: ['White', '#ffffff'],
	0x02: ['Other', '#555555'],
	0x04: ['Red', '#d9342b'],
	0x05: ['Blue', '#2f6fce'],
	0x08: ['Black', '#000000'],
	0x0a: ['Gold', '#c9a227'],
	0x62: ['Blue (F)', '#2f6fce'],
};

// Error bits, from Brother's raster command reference ("error information")
const ERRORS_1: [number, string][] = [
	[0x01, 'no media'],
	[0x04, 'cutter jam'],
	[0x08, 'weak batteries'],
	[0x40, 'high-voltage adapter'],
];
const ERRORS_2: [number, string][] = [
	[0x01, 'wrong media'],
	[0x10, 'cover open'],
	[0x20, 'overheating'],
];

export interface Status {
	raw: Uint8Array;
	modelCode: number;
	errors: string[]; // known error bits, by name; printing is refused while any is set
	otherErrorBits: number; // error bits without a known meaning; reported only
	mediaWidthMm: number;
	mediaType: string;
	tapeColor: number;
	textColor: number;
}

function parseStatus(b: Uint8Array): Status {
	const errors: string[] = [];
	for (const [bit, name] of ERRORS_1) if (b[8] & bit) errors.push(name);
	for (const [bit, name] of ERRORS_2) if (b[9] & bit) errors.push(name);
	return {
		raw: b,
		modelCode: b[4],
		errors,
		otherErrorBits: (b[8] & ~0x4d) | ((b[9] & ~0x31) << 8),
		mediaWidthMm: b[10],
		mediaType: MEDIA_TYPES[b[11]] ?? `unknown media 0x${b[11].toString(16)}`,
		tapeColor: b[24],
		textColor: b[25],
	};
}

/** A 1-bit image: width runs along the tape, height across it. bits[y*width+x] = 1 is black. */
export interface Bitmap {
	width: number;
	height: number;
	bits: Uint8Array;
}

/** Move up to `dots` blank columns from the start of the label to its end,
    to make up for a printer that leaves extra tape before the print (a
    negative count moves them from the end to the start). Only blank columns
    move: a label with less padding than that is shifted as far as it has. */
export function shiftStart(bm: Bitmap, dots: number): Bitmap {
	const { width, height, bits } = bm;
	const blank = (x: number) => {
		for (let y = 0; y < height; ++y) if (bits[y * width + x]) return false;
		return true;
	};
	let n = 0;
	const want = Math.min(Math.abs(Math.round(dots)), width);
	if (dots > 0) while (n < want && blank(n)) ++n;
	else while (n < want && blank(width - 1 - n)) ++n;
	if (n === 0) return bm;
	const out = new Uint8Array(bits.length);
	for (let y = 0; y < height; ++y) {
		const row = bits.subarray(y * width, (y + 1) * width);
		if (dots > 0) out.set(row.subarray(n), y * width); // blank columns now at the end
		else out.set(row.subarray(0, width - n), y * width + n);
	}
	return { width, height, bits: out };
}

export interface PrintOptions {
	copies: number;
	chain: boolean; // skip the final feed and cut
	precut: boolean; // auto cut: cut before the label, and between copies
	feed: number | null; // blank tape before and after, in dots; null = printer default
}

const bytes = (...b: number[]) => Uint8Array.from(b);
const ESC = 0x1b;

export class Printer {
	status: Status | null = null;

	readonly transport: Transport;
	readonly model: Model;

	constructor(transport: Transport, model: Model) {
		this.transport = transport;
		this.model = model;
	}

	private send(data: Uint8Array) {
		return this.transport.send(data);
	}

	/** Reset: 100 zero bytes to clear the buffer, then ESC @ */
	async init() {
		const cmd = new Uint8Array(102);
		cmd[100] = ESC;
		cmd[101] = 0x40;
		await this.send(cmd);
	}

	/** Status request: ESC i S, then a 32-byte reply */
	async getStatus(timeoutMs = 3000): Promise<Status> {
		this.transport.flushInput();
		await this.send(bytes(ESC, 0x69, 0x53));
		const b = await this.transport.receive(32, timeoutMs);
		if (!b) throw new Error('No status reply from the printer');
		if (b[0] !== 0x80 || b[1] !== 0x20) {
			throw new Error(`Unexpected status reply: ${hex(b)}`);
		}
		this.status = parseStatus(b);
		return this.status;
	}

	/** Printable height in dots for the loaded tape, or 0 if unknown */
	tapePx(): number {
		const t = this.status && tapeByMm(this.status.mediaWidthMm);
		return t ? Math.min(t.px, this.model.maxPx) : 0;
	}

	/** Print the label, as many copies as asked, in one job; with auto cut
	    on, the printer cuts between copies. Reads the status first and refuses
	    to print if the printer reports an error or the label does not match
	    the loaded tape. */
	async print(bm: Bitmap, opt: PrintOptions, progress?: (msg: string, copy: number, copies: number) => void) {
		await this.init();
		const st = await this.getStatus();
		if (st.errors.length) throw new Error(`Printer reports: ${st.errors.join(', ')}`);
		const px = this.tapePx();
		if (px === 0) throw new Error(`Unknown tape width ${st.mediaWidthMm} mm`);
		if (bm.height !== px) {
			throw new Error(`The label is ${bm.height} dots high, but the loaded ${st.mediaWidthMm} mm tape needs ${px}`);
		}
		if (bm.width < 1) throw new Error('Nothing to print');
		for (let n = 1; n <= opt.copies; ++n) {
			progress?.(`Printing ${n} of ${opt.copies}`, n, opt.copies);
			await this.printImage(bm, opt);
			// every copy but the last ends with "print"; the last with "print with feeding"
			await this.finalize(opt.chain || n < opt.copies);
		}
	}

	/** Send one copy of the label: setup commands, then the raster lines */
	private async printImage(bm: Bitmap, opt: PrintOptions) {
		const m = this.model;
		if (m.packbits) await this.send(bytes(0x4d, 0x02)); // M 02: PackBits mode
		await this.rasterStart();
		if (m.infoCmd) await this.send(this.infoCmd(bm.width));
		if (m.d460btMagic) await this.send(bytes(ESC, 0x69, 0x64, 0x01, 0x00, 0x4d, 0x00));
		if (m.hasPrecut && opt.precut) await this.send(bytes(ESC, 0x69, 0x4d, 0x40)); // ESC i M: auto cut
		if (m.d460btMagic && opt.chain) {
			// ESC i K 00 (no cut at the end), followed by one extra 00 byte,
			// as sent by the implementation this was tested against.
			await this.send(bytes(ESC, 0x69, 0x4b, 0x00, 0x00));
		}
		if (opt.feed !== null) {
			// ESC i d: margin (feed) in dots; after the D460BT magic, which sets its own
			await this.send(bytes(ESC, 0x69, 0x64, opt.feed & 0xff, (opt.feed >> 8) & 0xff));
		}
		const lineBytes = m.maxPx / 8;
		const offset = m.maxPx / 2 - Math.floor(bm.height / 2) + m.pinOffset; // center on the printhead
		for (let x = 0; x < bm.width; ++x) {
			const line = new Uint8Array(lineBytes);
			for (let i = 0; i < bm.height; ++i) {
				if (bm.bits[(bm.height - 1 - i) * bm.width + x]) {
					const pin = offset + i;
					if (pin >= 0 && pin < m.maxPx) line[lineBytes - 1 - (pin >> 3)] |= 1 << (pin & 7);
				}
			}
			await this.send(this.rasterLine(line));
		}
	}

	/** Switch the printer to raster mode */
	private async rasterStart() {
		if (this.model.p700Init) {
			this.transport.flushInput();
			await this.send(bytes(ESC, 0x69, 0x61, 0x01)); // ESC i a 1: raster mode
			// the printer answers with a status reply; discard it
			await this.transport.receive(32, 1000);
		} else {
			await this.send(bytes(ESC, 0x69, 0x52, 0x01)); // ESC i R 1: raster graphics
		}
	}

	/** ESC i z: print information */
	private infoCmd(rasterLines: number) {
		const cmd = new Uint8Array(13);
		cmd.set([ESC, 0x69, 0x7a]);
		cmd[5] = this.status?.mediaWidthMm ?? 0;
		cmd[7] = rasterLines & 0xff;
		cmd[8] = (rasterLines >> 8) & 0xff;
		cmd[9] = (rasterLines >> 16) & 0xff;
		cmd[10] = (rasterLines >> 24) & 0xff;
		if (this.model.d460btMagic) cmd[11] = 0x02; // feed the end of the label and stop cleanly
		return cmd;
	}

	/** One raster line: G n1 n2 data */
	private rasterLine(line: Uint8Array) {
		const len = line.length;
		if (this.model.packbits) {
			// a single uncompressed PackBits run
			const buf = new Uint8Array(len + 4);
			buf.set([0x47, len + 1, 0, len - 1]);
			buf.set(line, 4);
			return buf;
		}
		const buf = new Uint8Array(len + 3);
		buf.set([0x47, len, 0]);
		buf.set(line, 3);
		return buf;
	}

	/** End the page: 0x1a prints and feeds (and cuts), 0x0c prints without */
	private async finalize(chain: boolean) {
		const noCut = chain && !this.model.d460btMagic; // D460BT-style printers chain via ESC i K
		await this.send(bytes(noCut ? 0x0c : 0x1a));
	}
}

export const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ');

export function describeStatus(st: Status): string {
	const tape = tapeByMm(st.mediaWidthMm)?.label ?? `${st.mediaWidthMm} mm`;
	const bg = TAPE_COLORS[st.tapeColor]?.[0] ?? `color 0x${st.tapeColor.toString(16)}`;
	const ink = TEXT_COLORS[st.textColor]?.[0] ?? `color 0x${st.textColor.toString(16)}`;
	let state = st.errors.length ? `error: ${st.errors.join(', ')}` : 'ready';
	if (st.otherErrorBits) state += ` (unknown error bits 0x${st.otherErrorBits.toString(16).padStart(4, '0')})`;
	return `${tape} ${st.mediaType}, ${ink} on ${bg} · ${state}`;
}

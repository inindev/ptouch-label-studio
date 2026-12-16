// Test vectors for the firmware's printer.c, made by running the label
// editor's own src/printer.ts with a fake transport that records every send.
// Run with Node.js 23.6 or later (it runs TypeScript directly):
//   node tests/gen_vectors.ts > vectors.txt
//
// Format, one item per line:
//   case <name>
//   model <USB product ID, hex>
//   status <32 bytes, hex> | status none        the printer's reply to each request
//   bitmap <width> <height> <lines, hex>        lines as printer.c takes them
//   options <copies> <chain 0|1> <precut 0|1> <feed, -1 for none>
//   expect ok | expect <error>
//   send <hex>                                  each send, in order
//   end

import { MODELS, Printer, type Bitmap, type PrintOptions } from '../../src/printer.ts';
import type { Transport } from '../../src/transport.ts';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

class RecordingTransport implements Transport {
	readonly kind = 'usb' as const;
	sends: Uint8Array[] = [];
	reply: Uint8Array | null;
	constructor(reply: Uint8Array | null) {
		this.reply = reply;
	}
	async send(data: Uint8Array) {
		this.sends.push(Uint8Array.from(data));
	}
	async receive(n: number): Promise<Uint8Array | null> {
		return this.reply ? this.reply.slice(0, n) : null;
	}
	flushInput() {}
	async close() {}
}

function status(o: { widthMm: number; err8?: number; err9?: number; bad?: boolean }) {
	const b = new Uint8Array(32);
	b[0] = o.bad ? 0x81 : 0x80;
	b[1] = 0x20;
	b[4] = 0x71;
	b[8] = o.err8 ?? 0;
	b[9] = o.err9 ?? 0;
	b[10] = o.widthMm;
	b[11] = 0x01; // laminated tape
	b[24] = 0x01; // white
	b[25] = 0x08; // black
	return b;
}

// a small fixed pseudo-random generator, so the vectors do not change between runs
let seed = 12345;
const random = () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 16) / 65536;

function bitmap(width: number, height: number, fill: (x: number, y: number) => boolean): Bitmap {
	const bits = new Uint8Array(width * height);
	for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) bits[y * width + x] = fill(x, y) ? 1 : 0;
	return { width, height, bits };
}

/** The bitmap as printer.c takes it: per raster line (x), ceil(height/8) bytes, bit 7 of byte 0 = row 0 */
function packLines(bm: Bitmap) {
	const per = Math.ceil(bm.height / 8);
	const out = new Uint8Array(bm.width * per);
	for (let x = 0; x < bm.width; ++x)
		for (let y = 0; y < bm.height; ++y)
			if (bm.bits[y * bm.width + x]) out[x * per + (y >> 3)] |= 0x80 >> (y & 7);
	return out;
}

function errorKind(message: string) {
	if (/^Printer reports/.test(message)) return 'printer';
	if (/^Unknown tape width/.test(message)) return 'unknown_tape';
	if (/dots high/.test(message)) return 'height';
	if (/^Nothing to print/.test(message)) return 'empty';
	if (/^No status reply/.test(message)) return 'no_status';
	if (/^Unexpected status reply/.test(message)) return 'bad_status';
	throw new Error(`unexpected error: ${message}`);
}

interface Case {
	name: string;
	pid: number;
	reply: Uint8Array | null;
	bm: Bitmap;
	opt: PrintOptions;
}

const P710 = 0x20af;
const D610 = 0x20e1;
const PX: Record<number, number> = { 4: 24, 6: 32, 9: 52, 12: 76, 18: 120, 24: 128 };
const opt = (o: Partial<PrintOptions> = {}): PrintOptions => ({ copies: 1, chain: false, precut: true, feed: 1, ...o });
const randomBitmap = (w: number, h: number) => bitmap(w, h, () => random() < 0.4);

const cases: Case[] = [];
for (const pid of [P710, D610]) {
	const m = pid === P710 ? 'p710' : 'd610';
	for (const mm of [4, 6, 9, 12, 18, 24]) {
		cases.push({ name: `${m}_tape${mm}_random`, pid, reply: status({ widthMm: mm }), bm: randomBitmap(40, PX[mm]), opt: opt() });
	}
	cases.push({ name: `${m}_edges`, pid, reply: status({ widthMm: 12 }), opt: opt(),
		bm: bitmap(8, 76, (x, y) => y === 0 || y === 75 || x === 0 || x === 7) });
	cases.push({ name: `${m}_black_24mm`, pid, reply: status({ widthMm: 24 }), opt: opt(), bm: bitmap(5, 128, () => true) });
	cases.push({ name: `${m}_one_line`, pid, reply: status({ widthMm: 9 }), opt: opt(), bm: randomBitmap(1, 52) });
	cases.push({ name: `${m}_long`, pid, reply: status({ widthMm: 18 }), opt: opt(), bm: randomBitmap(700, 120) });
	cases.push({ name: `${m}_copies3`, pid, reply: status({ widthMm: 12 }), opt: opt({ copies: 3 }), bm: randomBitmap(20, 76) });
	cases.push({ name: `${m}_copies2_chain`, pid, reply: status({ widthMm: 12 }), opt: opt({ copies: 2, chain: true }), bm: randomBitmap(20, 76) });
	cases.push({ name: `${m}_chain_noprecut`, pid, reply: status({ widthMm: 6 }), opt: opt({ chain: true, precut: false }), bm: randomBitmap(12, 32) });
	cases.push({ name: `${m}_feed_default`, pid, reply: status({ widthMm: 12 }), opt: opt({ feed: null }), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_feed_300`, pid, reply: status({ widthMm: 12 }), opt: opt({ feed: 300 }), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_other_error_bits`, pid, reply: status({ widthMm: 12, err8: 0x02, err9: 0x80 }), opt: opt(), bm: randomBitmap(10, 76) });
	// refusals
	cases.push({ name: `${m}_err_no_media`, pid, reply: status({ widthMm: 12, err8: 0x01 }), opt: opt(), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_err_cover_open`, pid, reply: status({ widthMm: 12, err9: 0x10 }), opt: opt(), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_err_unknown_tape`, pid, reply: status({ widthMm: 7 }), opt: opt(), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_err_height`, pid, reply: status({ widthMm: 24 }), opt: opt(), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_err_empty`, pid, reply: status({ widthMm: 12 }), opt: opt(), bm: bitmap(0, 76, () => false) });
	cases.push({ name: `${m}_err_no_status`, pid, reply: null, opt: opt(), bm: randomBitmap(10, 76) });
	cases.push({ name: `${m}_err_bad_status`, pid, reply: status({ widthMm: 12, bad: true }), opt: opt(), bm: randomBitmap(10, 76) });
}

const out: string[] = [];
for (const c of cases) {
	const model = MODELS.find((m) => m.pid === c.pid)!;
	const t = new RecordingTransport(c.reply);
	const printer = new Printer(t, model);
	let expect = 'ok';
	try {
		await printer.print(c.bm, c.opt);
	} catch (e) {
		expect = errorKind((e as Error).message);
	}
	out.push(`case ${c.name}`);
	out.push(`model ${c.pid.toString(16)}`);
	out.push(`status ${c.reply ? hex(c.reply) : 'none'}`);
	out.push(`bitmap ${c.bm.width} ${c.bm.height} ${hex(packLines(c.bm))}`);
	out.push(`options ${c.opt.copies} ${c.opt.chain ? 1 : 0} ${c.opt.precut ? 1 : 0} ${c.opt.feed ?? -1}`);
	out.push(`expect ${expect}`);
	for (const s of t.sends) out.push(`send ${hex(s)}`);
	out.push('end');
}
process.stdout.write(out.join('\n') + '\n');

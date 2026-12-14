// The label design and its on-screen view. One canvas pixel is one printer
// dot: the label is as many pixels high as the tape's printable area, and as
// long as its content (or a fixed length). What the view shows is the exact
// black-and-white bitmap that gets printed.
//
// Item positions are in content dots, measured from the end of the padding
// before the content. toBitmapX() and fromBitmapX() convert to and from the
// printed strip.

import { cssFamily } from './fonts';
import type { Bitmap } from './printer';

interface Base {
	id: number;
	x: number; // left edge, in dots along the tape
	dy: number; // dots the item's center sits below the tape's centerline (above when negative)
}
export interface TextItem extends Base {
	kind: 'text';
	text: string;
	font: string; // font family
	size: number; // px = dots
	fit: SizePreset | null; // size kept at this share of the tape height; null: size set by hand
	bold: boolean;
	italic: boolean;
}
export interface ImageItem extends Base {
	kind: 'image';
	name: string;
	image: ImageBitmap;
	scale: number;
	invert: boolean;
}
export type Item = TextItem | ImageItem;
export type SizePreset = 'small' | 'medium' | 'max';
export type NewItem = Omit<TextItem, 'id'> | Omit<ImageItem, 'id'>;

/** Printer dots per millimeter (180 dpi) */
export const DOTS_PER_MM = 180 / 25.4;

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export class Label {
	items: Item[] = [];
	tapeMm = 12;
	heightPx = 76; // printable dots across the tape
	autoLength = true;
	fixedLengthPx = 280; // whole label, padding included, when not autoLength
	padBefore = 50; // blank tape before the content, in dots (7 mm)
	padAfter = 50; // blank tape after the content, in dots (7 mm)
	threshold = 128; // luminance below this prints black
	private nextId = 1;
	private measure = document.createElement('canvas').getContext('2d')!;

	add(item: NewItem): Item {
		const it = { ...item, id: this.nextId++ } as Item;
		this.items.push(it);
		return it;
	}

	remove(item: Item) {
		this.items = this.items.filter((i) => i !== item);
	}

	font(t: TextItem) {
		const family = cssFamily(t.font);
		return `${t.italic ? 'italic ' : ''}${t.bold ? 'bold ' : ''}${t.size}px ${family}, sans-serif`;
	}

	private textLayout(t: TextItem) {
		const ctx = this.measure;
		ctx.font = this.font(t);
		const lines = t.text.split('\n');
		const m = ctx.measureText('Hg');
		const lineH = Math.ceil(m.fontBoundingBoxAscent) + Math.ceil(m.fontBoundingBoxDescent);
		// Lines are placed by the capital height and the baseline, as CSS
		// text-box-trim does with "cap alphabetic", not by the ascent the font
		// reports: some fonts report one smaller than their capitals (Rockwell),
		// and the text then sits high. The item's center is halfway between the
		// first line's capital height and the last line's baseline, so
		// capitals center on the tape; ascenders and descenders reach past that.
		const cap = Math.ceil(ctx.measureText('H').actualBoundingBoxAscent);
		const over = Math.max(0, Math.ceil(ctx.measureText('bdfhklH').actualBoundingBoxAscent) - cap);
		const under = Math.max(0, Math.ceil(ctx.measureText('gjpqy').actualBoundingBoxDescent));
		const trim = (lines.length - 1) * lineH + cap; // first capital height to last baseline
		// Measure the ink, not the advance width: italic and some other glyphs
		// reach past the advance (or start left of the origin), and the block
		// must hold all of it.
		// left: how far the ink reaches left of where a line is drawn (negative
		// when it starts to the right of it); right: how far it reaches right
		let left = -Infinity;
		let right = -Infinity;
		for (const line of lines) {
			if (!line.trim()) continue;
			const lm = ctx.measureText(line);
			left = Math.max(left, Math.ceil(lm.actualBoundingBoxLeft));
			right = Math.max(right, Math.ceil(lm.actualBoundingBoxRight));
		}
		if (left === -Infinity) [left, right] = [0, 1]; // no visible text
		// originX: where each line is drawn so the leftmost ink is at the block's left edge
		return {
			lines,
			lineH,
			originX: left,
			w: Math.max(1, left + right),
			h: over + trim + under,
			baseline: over + cap, // the first line's baseline, from the block's top
			center: over + trim / 2, // the item's center, from the block's top
		};
	}

	/** The item's box, and its center from the box's top */
	private box(it: Item) {
		if (it.kind === 'text') {
			const l = this.textLayout(it);
			return { w: l.w, h: l.h, center: l.center };
		}
		const w = Math.max(1, Math.round(it.image.width * it.scale));
		const h = Math.max(1, Math.round(it.image.height * it.scale));
		return { w, h, center: h / 2 };
	}

	bounds(it: Item): Rect {
		const { w, h, center } = this.box(it);
		const y = Math.round(this.centerY() + it.dy - center);
		return { x: it.x, y, w, h };
	}

	/** The tape's centerline, in dots across the printable band */
	centerY() {
		return this.heightPx / 2;
	}

	/** The item's center across the tape, in dots */
	itemCenterY(it: Item) {
		return this.bounds(it).y + this.box(it).center;
	}

	/** An offset from the centerline in whole millimeters, kept on the tape */
	snapDy(dy: number, free = false): number {
		const half = Math.floor(this.heightPx / 2);
		const d = free ? Math.round(dy) : Math.round(Math.round(dy / DOTS_PER_MM) * DOTS_PER_MM);
		return Math.min(half, Math.max(-half, d));
	}

	/** Length of the content in dots, without the padding. Item positions are relative to its start. */
	contentPx(): number {
		if (!this.autoLength) return Math.max(1, this.fixedLengthPx - this.padBefore - this.padAfter);
		let end = 1;
		for (const it of this.items) {
			const b = this.bounds(it);
			end = Math.max(end, b.x + b.w);
		}
		return end;
	}

	/** Length of the printed label in dots, padding included */
	lengthPx(): number {
		return this.padBefore + this.contentPx() + this.padAfter;
	}

	/** Content dots to printed-strip dots */
	toBitmapX(x: number): number {
		return this.padBefore + x;
	}

	/** Printed-strip dots to content dots */
	fromBitmapX(bx: number): number {
		return bx - this.padBefore;
	}

	/** The nearest edges to the left and right of an item: other items, the
	    start of the content and, with a fixed length,
	    its end. null where there is none. */
	neighbors(it: Item): { left: number | null; right: number | null } {
		const b = this.bounds(it);
		const x0 = b.x;
		const x1 = b.x + b.w;
		let left: number | null = x0 >= 0 ? 0 : null;
		let right: number | null = null;
		if (!this.autoLength) {
			const end = this.contentPx();
			if (end >= x1) right = end;
		}
		for (const o of this.items) {
			if (o === it) continue;
			const ob = this.bounds(o);
			const oRight = ob.x + ob.w;
			if (oRight <= x0 && (left === null || oRight > left)) left = oRight;
			if (ob.x >= x1 && (right === null || ob.x < right)) right = ob.x;
		}
		return { left, right };
	}

	/** Where to put an item moved to x: the gap to its left neighbor in whole
	    millimeters, or on the millimeter grid when there is none */
	snapX(it: Item, x: number): number {
		const saved = it.x;
		it.x = x;
		const { left } = this.neighbors(it);
		it.x = saved;
		const from = left ?? 0;
		return from + Math.round(Math.round((x - from) / DOTS_PER_MM) * DOTS_PER_MM);
	}

	/** Size that makes a text item fill the tape height when centered: its
	    ascenders and descenders, either side of its center, stay on the tape */
	fitTextSize(t: TextItem): number {
		const need = (size: number) => {
			const l = this.textLayout({ ...t, size });
			return 2 * Math.max(l.center, l.h - l.center);
		};
		let size = t.size;
		for (let i = 0; i < 4; ++i) size = Math.max(4, Math.floor((size * this.heightPx) / need(size)));
		while (size > 4 && need(size) > this.heightPx) --size;
		return size;
	}

	/** The item at a point in content dots */
	hit(x: number, y: number): Item | null {
		for (let i = this.items.length - 1; i >= 0; --i) {
			const b = this.bounds(this.items[i]);
			if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) return this.items[i];
		}
		return null;
	}

	/** Draw the design and reduce it to the 1-bit bitmap that is printed,
	    with the padding before and after the content */
	render(): Bitmap {
		const width = this.lengthPx();
		const height = this.heightPx;
		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
		ctx.fillStyle = '#fff';
		ctx.fillRect(0, 0, width, height);
		ctx.save();
		ctx.translate(this.padBefore, 0);
		this.drawItems(ctx);
		ctx.restore();
		const px = ctx.getImageData(0, 0, width, height).data;
		const bits = new Uint8Array(width * height);
		for (let i = 0; i < bits.length; ++i) {
			const lum = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
			bits[i] = lum < this.threshold ? 1 : 0;
		}
		return { width, height, bits };
	}

	private drawItems(ctx: CanvasRenderingContext2D) {
		ctx.fillStyle = '#000';
		for (const it of this.items) {
			if (it.kind === 'text') {
				const l = this.textLayout(it);
				ctx.font = this.font(it);
				ctx.textBaseline = 'alphabetic';
				const y = this.bounds(it).y;
				l.lines.forEach((line, i) => ctx.fillText(line, it.x + l.originX, y + l.baseline + i * l.lineH));
			} else {
				const b = this.bounds(it);
				ctx.save();
				if (it.invert) ctx.filter = 'invert(1)';
				ctx.drawImage(it.image, b.x, b.y, b.w, b.h);
				ctx.restore();
			}
		}
	}
}

/** Load a picture file as an ImageBitmap with transparency flattened onto white */
export async function loadImage(file: File): Promise<ImageBitmap> {
	const src = await createImageBitmap(file);
	const c = document.createElement('canvas');
	c.width = src.width;
	c.height = src.height;
	const ctx = c.getContext('2d')!;
	ctx.fillStyle = '#fff';
	ctx.fillRect(0, 0, c.width, c.height);
	ctx.drawImage(src, 0, 0);
	src.close();
	return createImageBitmap(c);
}

/** Bitmap to PNG, black on white */
export function bitmapToPng(bm: Bitmap): Promise<Blob> {
	const c = document.createElement('canvas');
	c.width = bm.width;
	c.height = bm.height;
	const ctx = c.getContext('2d')!;
	const img = ctx.createImageData(bm.width, bm.height);
	for (let i = 0; i < bm.bits.length; ++i) {
		const v = bm.bits[i] ? 0 : 255;
		img.data.set([v, v, v, 255], i * 4);
	}
	ctx.putImageData(img, 0, 0);
	return new Promise((resolve, reject) =>
		c.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG export failed'))), 'image/png'),
	);
}

function cssColor(css: string): [number, number, number] {
	const n = parseInt(css.slice(1), 16);
	return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** A #rrggbb color with an alpha, for canvas */
function rgba(hex: string, a: number) {
	const [r, g, b] = cssColor(hex);
	return `rgba(${r},${g},${b},${a})`;
}

/** The zoomed, editable view: the strip of tape that comes out of the printer.
    From left to right: the leader (the tape between the cutter and the print
    head, cut off as waste when precut is on), then the label with its padding
    before and after and a cut after it (none when chaining). */
export class LabelView {
	zoom = 4;
	selected: Item | null = null;
	/** the item under the pointer, or the one hovered in the panel's list */
	hover: Item | null = null;
	tapeColor = '#ffffff';
	inkColor = '#000000';
	bitmap: Bitmap | null = null;
	leaderPx = 142; // dots of tape before the print starts (20 mm)
	precut = true;
	chain = false;
	/** called after any change the user makes in the view */
	onChange: () => void = () => {};
	onSelect: (item: Item | null) => void = () => {};
	/** called when a drag that moved something ends */
	onDragEnd: () => void = () => {};
	private drag: {
		item: Item;
		px: number; // where the pointer went down, in CSS px
		py: number;
		ix: number; // where the item was
		idy: number;
		free: boolean;
		moved: boolean;
		across: boolean; // moved across the tape at some point
	} | null = null;
	private small = document.createElement('canvas');
	private static readonly OVERHANG = 14; // CSS px that cut lines reach past the tape
	private static readonly TAIL = 24; // dots of tape shown after the label when chaining
	private static readonly AMBER = '#f59e0b'; // drag measurements
	private static readonly AMBER_INK = '#1c1917';

	constructor(
		private canvas: HTMLCanvasElement,
		private ruler: HTMLCanvasElement,
		private label: Label,
	) {
		canvas.addEventListener('pointerdown', (e) => this.pointerDown(e));
		canvas.addEventListener('pointermove', (e) => this.pointerMove(e));
		canvas.addEventListener('pointerup', () => this.endDrag());
		canvas.addEventListener('pointercancel', () => this.endDrag());
		canvas.addEventListener('pointerleave', () => this.setHover(null));
		matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.redraw());
	}

	/** Unprintable tape above and below the print area, in dots */
	private marginPx() {
		const tapeDots = Math.round((this.label.tapeMm / 25.4) * 180);
		return Math.max(0, Math.floor((tapeDots - this.label.heightPx) / 2));
	}

	/** Dots of tape drawn after the label: a short continuing strip when chaining */
	private tailPx() {
		return this.chain ? LabelView.TAIL : 0;
	}

	/** Where the printed bitmap starts on the canvas, in dots */
	private printStart() {
		return this.leaderPx;
	}

	/** A zoom that makes the tape about 240 screen pixels high, and the whole
	    strip fit the stage's width when it can */
	autoZoom(stageWidth = Infinity) {
		const h = this.label.heightPx + 2 * this.marginPx();
		const w = this.leaderPx + this.label.lengthPx() + this.tailPx();
		const byHeight = Math.round(240 / h);
		const byWidth = Math.floor(stageWidth / w);
		this.zoom = Math.min(12, Math.max(1, Math.min(byHeight, byWidth)));
	}

	select(item: Item | null) {
		this.selected = item;
		this.onSelect(item);
		this.redraw();
	}

	setHover(item: Item | null) {
		if (item === this.hover) return;
		this.hover = item;
		this.redraw();
	}

	/** Size a canvas for crisp drawing on high-density screens; returns its context
	    scaled so that one unit is one CSS pixel */
	private fit(c: HTMLCanvasElement, w: number, h: number) {
		const dpr = window.devicePixelRatio || 1;
		c.width = Math.round(w * dpr);
		c.height = Math.round(h * dpr);
		c.style.width = `${w}px`;
		c.style.height = `${h}px`;
		const ctx = c.getContext('2d')!;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		return ctx;
	}

	/** Canvas x, in CSS px, of a printed-strip dot */
	private sx(bx: number) {
		return (this.printStart() + bx) * this.zoom;
	}

	redraw() {
		const label = this.label;
		const bm = label.render();
		this.bitmap = bm;
		const z = this.zoom;
		const OH = LabelView.OVERHANG;
		const margin = this.marginPx();
		const tapeH = (label.heightPx + 2 * margin) * z;
		const lead = this.printStart() * z;
		const end = lead + bm.width * z;
		const W = end + this.tailPx() * z + OH; // room for the end cut line
		const H = tapeH + 2 * OH;
		const css = getComputedStyle(this.canvas);
		const accent = css.getPropertyValue('--accent').trim() || '#0a5cff';
		const ink = css.getPropertyValue('--ink').trim() || '#14171c';

		// the bitmap in tape and ink colors, 1 pixel per dot
		this.small.width = bm.width;
		this.small.height = bm.height;
		const sctx = this.small.getContext('2d')!;
		const img = sctx.createImageData(bm.width, bm.height);
		const bg = cssColor(this.tapeColor);
		const fg = cssColor(this.inkColor);
		for (let i = 0; i < bm.bits.length; ++i) img.data.set([...(bm.bits[i] ? fg : bg), 255], i * 4);
		sctx.putImageData(img, 0, 0);

		const ctx = this.fit(this.canvas, W, H);
		ctx.imageSmoothingEnabled = false;
		ctx.translate(0, OH);

		// the tape: leader, label and, when chaining, the tape that stays attached
		ctx.save();
		ctx.shadowColor = 'rgba(16,24,40,0.18)';
		ctx.shadowBlur = 10;
		ctx.shadowOffsetY = 2;
		ctx.fillStyle = this.tapeColor;
		ctx.fillRect(0, 0, end + this.tailPx() * z, tapeH);
		ctx.restore();
		ctx.drawImage(this.small, lead, margin * z, bm.width * z, bm.height * z);

		if (this.precut) {
			// the leader is cut off: show it as a separate, dimmed piece
			ctx.fillStyle = rgba(css.getPropertyValue('--stage').trim() || '#e9ebef', 0.62);
			ctx.fillRect(0, 0, lead, tapeH);
			this.caption(ctx, 'waste', lead / 2, tapeH / 2, css);
		} else {
			this.caption(ctx, 'leader', lead / 2, tapeH / 2, css);
		}
		if (this.chain) {
			ctx.fillStyle = rgba(css.getPropertyValue('--stage').trim() || '#e9ebef', 0.62);
			ctx.fillRect(end, 0, this.tailPx() * z, tapeH);
		}

		// padding edges and the printable band, as faint guides
		ctx.strokeStyle = rgba(accent, 0.35);
		ctx.lineWidth = 1;
		ctx.setLineDash([3, 4]);
		ctx.beginPath();
		for (const x of [this.sx(label.padBefore), this.sx(label.padBefore + label.contentPx())]) {
			ctx.moveTo(Math.round(x) + 0.5, margin * z);
			ctx.lineTo(Math.round(x) + 0.5, (margin + label.heightPx) * z);
		}
		for (const y of [margin * z + 0.5, (margin + label.heightPx) * z - 0.5]) {
			ctx.moveTo(lead, y);
			ctx.lineTo(end, y);
		}
		ctx.stroke();

		// cuts: before the label when precut, and at the end unless chaining
		ctx.strokeStyle = ink;
		ctx.lineWidth = 1.5;
		ctx.setLineDash([5, 4]);
		ctx.beginPath();
		const cuts = [...(this.precut ? [lead] : []), ...(this.chain ? [] : [end])];
		for (const x of cuts) {
			ctx.moveTo(Math.round(x) + 0.5, -OH);
			ctx.lineTo(Math.round(x) + 0.5, tapeH + OH);
		}
		ctx.stroke();
		ctx.setLineDash([]);

		// selection: only needed to tell items apart, so none with a single item
		if (label.items.length > 1) {
			const hover = this.hover;
			if (hover && hover !== this.selected && label.items.includes(hover)) this.outline(ctx, hover, rgba(accent, 0.45), 1);
			if (this.selected) this.outline(ctx, this.selected, accent, 1.5);
		}

		if (this.drag?.moved) this.drawMeasurements(ctx, this.drag);

		this.drawRuler(W, css);
	}

	/** A rectangle a few pixels outside an item */
	private outline(ctx: CanvasRenderingContext2D, it: Item, color: string, width: number) {
		const z = this.zoom;
		const label = this.label;
		ctx.strokeStyle = color;
		ctx.lineWidth = width;
		const b = label.bounds(it);
		const gap = 3;
		const x0 = Math.round(this.sx(label.toBitmapX(b.x))) - gap;
		const x1 = Math.round(this.sx(label.toBitmapX(b.x + b.w))) + gap;
		const y = Math.round((this.marginPx() + b.y) * z) - gap;
		ctx.strokeRect(x0 + 0.5, y + 0.5, x1 - x0 - 1, Math.round(b.h * z) + 2 * gap - 1);
	}

	/** While dragging: the gaps to the nearest edges on each side, as dashed
	    amber lines with the distance in the middle; gaps are measured up to
	    the padding guides. Once the item has moved across the tape, or sits
	    off center: the tape's centerline, and the distance from it to the
	    item's center. */
	private drawMeasurements(ctx: CanvasRenderingContext2D, d: NonNullable<LabelView['drag']>) {
		const label = this.label;
		const it = d.item;
		const b = label.bounds(it);
		const { left, right } = label.neighbors(it);
		const at = (x: number) => this.sx(label.toBitmapX(x));
		const sy = (y: number) => Math.round((this.marginPx() + y) * this.zoom) + 0.5;
		const y = sy(label.itemCenterY(it));
		const text = (dots: number) => `${(Math.abs(dots) / DOTS_PER_MM).toFixed(d.free ? 1 : 0)} mm`;

		if (d.across || it.dy !== 0) {
			const c = sy(label.centerY());
			this.dashed(ctx, this.sx(0), c, this.sx(label.lengthPx()), c);
			if (it.dy !== 0) {
				const x = Math.round(at(b.x + b.w / 2)) + 0.5;
				this.measureLine(ctx, x, c, x, y, text(it.dy));
			}
		}
		if (left !== null) this.measureLine(ctx, at(left), y, at(b.x), y, text(b.x - left));
		if (right !== null) {
			const x1 = b.x + b.w;
			this.measureLine(ctx, at(x1), y, at(right), y, text(right - x1));
		}
	}

	private dashed(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
		ctx.save();
		ctx.strokeStyle = LabelView.AMBER;
		ctx.lineWidth = 1.5;
		ctx.setLineDash([4, 3]);
		ctx.beginPath();
		ctx.moveTo(x0, y0);
		ctx.lineTo(x1, y1);
		ctx.stroke();
		ctx.restore();
	}

	/** A dashed amber line with its length in a pill in the middle */
	private measureLine(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, text: string) {
		this.dashed(ctx, x0, y0, x1, y1);
		ctx.save();
		ctx.font = '600 11px system-ui, sans-serif';
		const w = Math.ceil(ctx.measureText(text).width) + 12;
		const h = 18;
		const cx = (x0 + x1) / 2;
		const cy = Math.round((y0 + y1) / 2);
		ctx.fillStyle = LabelView.AMBER;
		ctx.beginPath();
		ctx.roundRect(Math.round(cx - w / 2), cy - h / 2, w, h, h / 2);
		ctx.fill();
		ctx.fillStyle = LabelView.AMBER_INK;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillText(text, cx, cy + 1);
		ctx.restore();
	}

	/** Small centered caption on the tape */
	private caption(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, css: CSSStyleDeclaration) {
		ctx.save();
		ctx.font = '600 11px system-ui, sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillStyle = css.getPropertyValue('--muted').trim() || '#6b7280';
		ctx.fillText(text, x, y);
		ctx.restore();
	}

	/** Where the ruler's 0 is, in printed-strip dots: where the label starts
	    when precut is on, the very end of the tape otherwise */
	private rulerOrigin() {
		return this.precut ? 0 : -this.printStart();
	}

	/** Millimeter ruler */
	private drawRuler(W: number, css: CSSStyleDeclaration) {
		const H = 22;
		const ctx = this.fit(this.ruler, W, H);
		const ink = css.getPropertyValue('--muted').trim() || '#6b7280';
		const strong = css.getPropertyValue('--ink').trim() || '#111';
		const pxPerMm = DOTS_PER_MM * this.zoom;
		const origin = this.sx(this.rulerOrigin());
		const endMm = (W - LabelView.OVERHANG - origin - this.tailPx() * this.zoom) / pxPerMm;
		ctx.font = '500 10px system-ui, sans-serif';
		ctx.textBaseline = 'top';
		const step = pxPerMm < 3 ? 5 : 1; // keep ticks apart when zoomed far out
		ctx.strokeStyle = ink;
		for (let mm = 0; mm <= endMm + 0.01; mm += step) {
			const x = Math.round(origin + mm * pxPerMm) + 0.5;
			const len = mm % 10 === 0 ? 10 : mm % 5 === 0 ? 6 : 3;
			ctx.beginPath();
			ctx.moveTo(x, H);
			ctx.lineTo(x, H - len);
			ctx.stroke();
			if (mm % 10 === 0) {
				ctx.fillStyle = mm === 0 ? strong : ink;
				ctx.fillText(mm === 0 ? '0 mm' : String(mm), x + 3, 2);
			}
		}
	}

	/** Printed-strip dots under the pointer */
	private stripX(e: PointerEvent, c: HTMLCanvasElement) {
		return (e.clientX - c.getBoundingClientRect().left) / this.zoom - this.printStart();
	}

	/** Moving freely, without snapping: ⌘ (Ctrl elsewhere) held */
	private free(e: PointerEvent) {
		return e.metaKey || e.ctrlKey;
	}

	private itemAt(e: PointerEvent): Item | null {
		const r = this.canvas.getBoundingClientRect();
		const x = this.label.fromBitmapX(this.stripX(e, this.canvas));
		const y = Math.floor((e.clientY - r.top - LabelView.OVERHANG) / this.zoom) - this.marginPx();
		return this.label.hit(x, y);
	}

	private pointerDown(e: PointerEvent) {
		const it = this.itemAt(e);
		// a single item stays selected: there is nothing else to pick
		if (it || this.label.items.length > 1) this.select(it);
		if (it) {
			this.canvas.setPointerCapture(e.pointerId);
			this.drag = { item: it, px: e.clientX, py: e.clientY, ix: it.x, idy: it.dy, free: false, moved: false, across: false };
		}
	}

	private pointerMove(e: PointerEvent) {
		const d = this.drag;
		if (!d) {
			const it = this.itemAt(e);
			this.canvas.style.cursor = it ? 'move' : 'default';
			this.setHover(it);
			return;
		}
		let mx = e.clientX - d.px;
		let my = e.clientY - d.py;
		// Shift keeps the move along the tape or across it, whichever is larger
		if (e.shiftKey) {
			if (Math.abs(mx) >= Math.abs(my)) my = 0;
			else mx = 0;
		}
		d.free = this.free(e);
		const raw = d.ix + Math.round(mx / this.zoom);
		d.item.x = d.free ? raw : this.label.snapX(d.item, raw);
		d.item.dy = this.label.snapDy(d.idy + my / this.zoom, d.free);
		if (d.item.dy !== d.idy) d.across = true;
		d.moved = true;
		this.redraw();
		this.onChange();
	}

	private endDrag() {
		const moved = this.drag?.moved;
		this.drag = null;
		if (moved) {
			this.redraw(); // without the measurements
			this.onDragEnd();
		}
	}
}

// Page wiring: connection, status, the inspector panels and printing.

import {
	DOTS_PER_MM,
	Label,
	LabelView,
	bitmapToPng,
	loadImage,
	type ImageItem,
	type Item,
	type SizePreset,
	type TextItem,
} from './editor';
import { Device, type DeviceStatus } from './device';
import * as fonts from './fonts';
import { History } from './history';
import { icons } from './icons';
import {
	BROTHER_VID,
	MODELS,
	Printer,
	TAPES,
	TAPE_COLORS,
	TEXT_COLORS,
	describeStatus,
	hex,
	modelByPid,
	shiftStart,
	tapeByMm,
} from './printer';
import { SerialTransport, UsbTransport, type Transport } from './transport';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
	logo: $('logo'),
	conn: $('conn'),
	connTitle: $('conn-title'),
	connDetail: $('conn-detail'),
	swatch: $('tape-swatch'),
	model: $<HTMLSelectElement>('model'),
	connectUsb: $<HTMLButtonElement>('connect-usb'),
	connectBt: $<HTMLButtonElement>('connect-bt'),
	refresh: $<HTMLButtonElement>('refresh'),
	disconnect: $<HTMLButtonElement>('disconnect'),
	deviceSettings: $<HTMLAnchorElement>('device-settings'),
	addText: $<HTMLButtonElement>('add-text'),
	addImage: $<HTMLButtonElement>('add-image'),
	hint: $('hint'),
	undo: $<HTMLButtonElement>('undo'),
	redo: $<HTMLButtonElement>('redo'),
	imageFile: $<HTMLInputElement>('image-file'),
	view: $<HTMLCanvasElement>('view'),
	ruler: $<HTMLCanvasElement>('ruler'),
	size: $('size'),
	zoomOut: $<HTMLButtonElement>('zoom-out'),
	zoomIn: $<HTMLButtonElement>('zoom-in'),
	zoomValue: $('zoom-value'),
	props: $('props'),
	tape: $<HTMLSelectElement>('tape'),
	autoLength: $<HTMLInputElement>('auto-length'),
	lengthMm: $<HTMLInputElement>('length-mm'),
	threshold: $<HTMLInputElement>('threshold'),
	thresholdValue: $('threshold-value'),
	copies: $<HTMLInputElement>('copies'),
	copiesDown: $<HTMLButtonElement>('copies-down'),
	copiesUp: $<HTMLButtonElement>('copies-up'),
	chain: $<HTMLInputElement>('chain'),
	precut: $<HTMLInputElement>('precut'),
	padBefore: $<HTMLInputElement>('pad-before'),
	padAfter: $<HTMLInputElement>('pad-after'),
	print: $<HTMLButtonElement>('print'),
	savePng: $<HTMLButtonElement>('save-png'),
	log: $('log'),
};

// static icons and button labels
ui.logo.innerHTML = icons.logo;
ui.connectUsb.innerHTML = `${icons.usb}<span>USB</span>`;
ui.connectBt.innerHTML = `${icons.bluetooth}<span>Bluetooth</span>`;
ui.refresh.innerHTML = icons.refresh;
ui.disconnect.innerHTML = `<span>Disconnect</span>`;
ui.addText.innerHTML = `${icons.text}<span>Text</span>`;
ui.addImage.innerHTML = `${icons.image}<span>Image</span>`;
ui.undo.innerHTML = icons.undo;
ui.redo.innerHTML = icons.redo;
const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
ui.undo.title = `Undo (${mod}Z)`;
ui.redo.title = `Redo (${mod === '⌘' ? '⇧⌘Z' : 'Ctrl+Y'})`;
ui.hint.textContent = `Drag to move, in 1 mm steps (hold ${mod === '⌘' ? '⌘' : 'Ctrl'} for none, Shift for one direction) · arrows move 1 mm, Shift 5 mm · Esc deselects`;
ui.zoomOut.innerHTML = icons.minus;
ui.zoomIn.innerHTML = icons.plus;
ui.copiesDown.innerHTML = icons.minus;
ui.copiesUp.innerHTML = icons.plus;
ui.savePng.innerHTML = `${icons.download}<span>Save as PNG</span>`;

function log(msg: string) {
	const t = new Date().toLocaleTimeString();
	ui.log.textContent = `${t}  ${msg}\n` + ui.log.textContent;
}

const mmToDots = (mm: number) => Math.round((mm / 25.4) * 180);
const dotsToMm = (dots: number) => (dots * 25.4) / 180;

/** Small element builder: el('div', { className: 'x' }, child, 'text') */
function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> = {},
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children);
	return e;
}

/** A button with an icon (static markup from icons.ts) and optional text */
function iconButton(icon: string, text: string, className: string, onClick: () => void, title = '') {
	const b = el('button', { className, title });
	b.innerHTML = icon;
	if (text) b.append(el('span', { textContent: text }));
	b.addEventListener('click', onClick);
	return b;
}

// ---------------------------------------------------------------- design

const label = new Label();
const view = new LabelView(ui.view, ui.ruler, label);
const history = new History(label);

for (const m of MODELS) ui.model.add(new Option(m.name, String(m.pid)));

/** The model the preview is for: the connected printer, the device's printer, or the one selected */
function currentModel() {
	const deviceModel = MODELS.find((m) => m.name === deviceStatus?.model);
	return printer?.model ?? deviceModel ?? modelByPid(Number(ui.model.value)) ?? MODELS[0];
}

function syncLeader() {
	view.leaderPx = mmToDots(currentModel().leaderMm);
	view.precut = ui.precut.checked;
	view.chain = ui.chain.checked;
}
ui.model.addEventListener('change', () => {
	syncLeader();
	refresh();
});
ui.precut.addEventListener('change', () => {
	syncLeader();
	refresh();
});
ui.chain.addEventListener('change', () => {
	syncLeader();
	refresh();
});

function padInput(input: HTMLInputElement, set: (dots: number) => void) {
	input.addEventListener('input', () => {
		const mm = Number(input.value);
		if (input.value !== '' && mm >= 0) {
			set(mmToDots(mm));
			refresh();
		}
	});
}
padInput(ui.padBefore, (d) => (label.padBefore = d));
padInput(ui.padAfter, (d) => (label.padAfter = d));

for (const t of TAPES) ui.tape.add(new Option(`${t.label} tape`, String(t.mm)));
ui.tape.addEventListener('change', () => setTape(Number(ui.tape.value)));

/** Room for the tape inside the stage, in CSS pixels */
const stageWidth = () => $('stage').clientWidth - 64;

function setTape(mm: number) {
	const t = tapeByMm(mm);
	if (!t) return;
	label.tapeMm = t.mm;
	label.heightPx = t.px;
	ui.tape.value = String(t.mm);
	view.autoZoom(stageWidth());
	refresh();
}

function showSize() {
	const bm = view.bitmap!;
	const tape = label.tapeMm === 4 ? 3.5 : label.tapeMm;
	const leader = currentModel().leaderMm;
	const note = ui.precut.checked ? `, plus about ${leader} mm of leader cut off` : `, including about ${leader} mm of leader`;
	const length = dotsToMm(bm.width) + (ui.precut.checked ? 0 : leader);
	ui.size.textContent = `Label ${length.toFixed(1)} × ${tape} mm${note}`;
	// while the length follows the content, its field shows the length it has
	if (label.autoLength) ui.lengthMm.value = dotsToMm(label.lengthPx()).toFixed(1);
	ui.zoomValue.textContent = `${view.zoom}×`;
	ui.zoomOut.disabled = view.zoom <= 1;
	ui.zoomIn.disabled = view.zoom >= 12;
}

/** Size presets, as a share of the largest size that fits the tape */
const sizePresets: { preset: SizePreset; text: string; share: number }[] = [
	{ preset: 'small', text: 'Small', share: 0.5 },
	{ preset: 'medium', text: 'Medium', share: 0.75 },
	{ preset: 'max', text: 'Max', share: 1 },
];

/** Text with a size preset follows changes to its text, font, style and the tape */
function applyFits() {
	for (const it of label.items) {
		if (it.kind !== 'text' || !it.fit) continue;
		const share = sizePresets.find((p) => p.preset === it.fit)!.share;
		it.size = Math.max(4, Math.floor(label.fitTextSize(it) * share));
	}
}

/** The font and size of the last text edited, kept in the browser for new
    text, so they last across reloads. Each address the page is served
    from has its own. */
const TEXT_STYLE_KEY = 'ptouch-label-studio.textStyle';
type TextStyle = Pick<TextItem, 'font' | 'size' | 'fit'>;

function savedTextStyle(): TextStyle {
	const fallback: TextStyle = { font: fonts.defaultFamily(), size: 48, fit: 'max' };
	let s: Partial<TextStyle> | null = null;
	try {
		s = JSON.parse(localStorage.getItem(TEXT_STYLE_KEY) ?? 'null');
	} catch {
		/* storage off, or not ours: use the defaults */
	}
	if (!s || typeof s !== 'object') return fallback;
	const size = s.size;
	return {
		// a font saved on another computer may not be installed here
		font: typeof s.font === 'string' && fonts.isInstalled(s.font) ? s.font : fallback.font,
		size: typeof size === 'number' && Number.isInteger(size) && size >= 4 && size <= 1000 ? size : fallback.size,
		fit: s.fit === null || sizePresets.some((p) => p.preset === s.fit) ? (s.fit as TextStyle['fit']) : fallback.fit,
	};
}

function saveTextStyle(t: TextItem) {
	try {
		localStorage.setItem(TEXT_STYLE_KEY, JSON.stringify({ font: t.font, size: t.size, fit: t.fit }));
	} catch {
		/* storage off: nothing is remembered */
	}
}

/** Updates the open properties panel after a refresh */
let syncProps: (() => void) | null = null;

/** Redraw after a change, and record it for undo. Changes with the same
    merge key in quick succession (typing, nudging) undo as one step. */
function refresh(merge?: string) {
	applyFits();
	keepSelection();
	if (view.selected?.kind === 'text') saveTextStyle(view.selected);
	syncLeader();
	syncProps?.();
	view.redraw();
	showSize();
	history.commit(merge);
	showUndo();
}

function showUndo() {
	ui.undo.disabled = !history.canUndo;
	ui.redo.disabled = !history.canRedo;
}

/** Drop a selection whose item is gone; a single item is always selected */
function keepSelection() {
	if (view.selected && !label.items.includes(view.selected)) view.select(null);
	if (!view.selected && label.items.length === 1) view.select(label.items[0]);
}

function undoRedo(redo: boolean) {
	const id = view.selected?.id;
	if (!(redo ? history.redo() : history.undo())) return;
	view.hover = null;
	// the same item, restored as a new object
	view.select(label.items.find((it) => it.id === id) ?? null);
	refresh();
}
ui.undo.addEventListener('click', () => undoRedo(false));
ui.redo.addEventListener('click', () => undoRedo(true));

ui.autoLength.addEventListener('change', () => {
	label.autoLength = ui.autoLength.checked;
	ui.lengthMm.disabled = label.autoLength;
	if (!label.autoLength) {
		label.fixedLengthPx = label.lengthPx();
		ui.lengthMm.value = dotsToMm(label.fixedLengthPx).toFixed(1);
	}
	refresh();
});
ui.lengthMm.addEventListener('input', () => {
	const mm = Number(ui.lengthMm.value);
	if (mm > 0) label.fixedLengthPx = mmToDots(mm);
	refresh();
});
ui.zoomOut.addEventListener('click', () => {
	view.zoom = Math.max(1, view.zoom - 1);
	refresh();
});
ui.zoomIn.addEventListener('click', () => {
	view.zoom = Math.min(12, view.zoom + 1);
	refresh();
});
ui.threshold.addEventListener('input', () => {
	label.threshold = Number(ui.threshold.value);
	ui.thresholdValue.textContent = ui.threshold.value;
	refresh();
});

/** Space left after an inserted item, in dots */
const INSERT_GAP = mmToDots(2);

/** Where a new item goes: after the content */
function insertX() {
	return label.items.length ? label.contentPx() + INSERT_GAP : 0;
}

function addText() {
	const t = label.add({
		kind: 'text',
		x: insertX(),
		dy: 0,
		text: 'Label',
		...savedTextStyle(), // font, size in dots, size preset
		bold: false,
		italic: false,
	}) as TextItem;
	view.select(t);
	refresh();
}
ui.addText.addEventListener('click', addText);

ui.addImage.addEventListener('click', () => ui.imageFile.click());
ui.imageFile.addEventListener('change', async () => {
	const file = ui.imageFile.files?.[0];
	ui.imageFile.value = '';
	if (!file) return;
	try {
		const image = await loadImage(file);
		// fit the image to the tape height, but never enlarge it
		const scale = Math.min(1, label.heightPx / image.height);
		const it = label.add({
			kind: 'image',
			x: insertX(),
			dy: 0,
			name: file.name,
			image,
			scale,
			invert: false,
		});
		view.select(it);
		refresh();
	} catch (e) {
		log(`Could not load ${file.name}: ${(e as Error).message}`);
	}
});

view.onChange = showSize;
view.onSelect = (it) => buildProps(it);
view.onDragEnd = () => refresh();

// keyboard: undo and redo, arrows nudge the selected item, Esc deselects
window.addEventListener('keydown', (e) => {
	const target = e.target as HTMLElement;
	const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
	const key = e.key.toLowerCase();
	if ((e.metaKey || e.ctrlKey) && (key === 'z' || key === 'y')) {
		if (inField && target.tagName !== 'SELECT') return; // the field's own undo
		undoRedo(key === 'y' || e.shiftKey);
		e.preventDefault();
		return;
	}
	const it = view.selected;
	if (!it || inField) return;
	if (e.key === 'Escape') {
		if (label.items.length > 1) view.select(null);
		return;
	}
	const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
	const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
	if (dx || dy) {
		// 1 mm, or 5 with Shift: along the tape keeping the gap to the left
		// neighbor in whole millimeters, across it from the centerline
		const mm = e.shiftKey ? 5 : 1;
		if (dx) it.x = label.snapX(it, it.x + dx * mm * DOTS_PER_MM);
		if (dy) it.dy = label.snapDy(it.dy + dy * mm * DOTS_PER_MM);
		refresh(`nudge:${it.id}`);
		e.preventDefault();
	}
});

function removeItem(it: Item) {
	label.remove(it);
	view.select(null);
	refresh();
}

// ---------------------------------------------------------------- inspector

/** A labeled number field */
function numberField(text: string, value: number, set: (v: number) => void, attrs: Partial<HTMLInputElement> = {}) {
	const input = el('input', { type: 'number', value: String(value), ...attrs });
	input.addEventListener('input', () => {
		if (input.value !== '' && !Number.isNaN(Number(input.value))) {
			set(Number(input.value));
			refresh(`field:${text}:${view.selected?.id}`);
		}
	});
	return { input, field: el('label', { className: 'field' }, el('span', { className: 'lbl', textContent: text }), input) };
}

function switchField(text: string, value: boolean, set: (v: boolean) => void) {
	const input = el('input', { type: 'checkbox', checked: value });
	input.addEventListener('change', () => {
		set(input.checked);
		refresh();
	});
	return el('label', { className: 'switch' }, input, el('i'), text);
}

/** Segmented buttons; each toggles or selects through its own handler */
function seg(buttons: { html: string; title: string; pressed: () => boolean; click: () => void }[]) {
	const box = el('div', { className: 'seg' });
	const sync = () => buttons.forEach((b, i) => box.children[i].setAttribute('aria-pressed', String(b.pressed())));
	for (const b of buttons) {
		const btn = el('button', { title: b.title });
		btn.innerHTML = b.html;
		btn.addEventListener('click', () => {
			b.click();
			sync();
			refresh();
		});
		box.append(btn);
	}
	sync();
	return Object.assign(box, { sync });
}

function panelHead(title: string, it: Item) {
	return el(
		'div',
		{ className: 'head' },
		el('h2', { textContent: title }),
		iconButton(icons.trash, '', 'btn icon ghost danger', () => removeItem(it), 'Delete'),
	);
}

/** The font family picker */
function fontControls(it: TextItem): HTMLElement[] {
	const family = el('select', { id: 'font-family' });
	let listed = false;
	for (const g of fonts.groups()) {
		const group = el('optgroup', { label: g.name });
		for (const f of g.families) {
			const o = new Option(f, f);
			o.style.fontFamily = fonts.cssFamily(f); // shown where the browser allows it
			group.append(o);
			listed ||= f === it.font;
		}
		family.append(group);
	}
	if (!listed) family.prepend(new Option(it.font, it.font));
	family.value = it.font;
	family.addEventListener('change', () => {
		it.font = family.value;
		refresh();
	});
	return [el('label', { className: 'field' }, el('span', { className: 'lbl', textContent: 'Font' }), family)];
}

/** What the object list calls an item */
function itemName(it: Item) {
	if (it.kind === 'image') return it.name;
	const line = it.text.split('\n').find((l) => l.trim())?.trim() ?? '';
	if (!line) return 'Empty text';
	return line.length > 28 ? `${line.slice(0, 27)}…` : line;
}

function thumbnail(image: ImageBitmap) {
	const c = el('canvas', { width: image.width, height: image.height });
	c.getContext('2d')!.drawImage(image, 0, 0);
	return el('img', { src: c.toDataURL(), alt: '' });
}

function buildProps(it: Item | null) {
	const p = ui.props;
	p.replaceChildren();
	syncProps = null;
	if (!it) {
		if (label.items.length > 1) {
			// pick an item from the list; hovering a row shows which one it is on the tape
			const rows = label.items.map((o) => {
				const icon = o.kind === 'text' ? icons.text : icons.image;
				const b = iconButton(icon, itemName(o), 'object', () => view.select(o));
				b.addEventListener('mouseenter', () => view.setHover(o));
				b.addEventListener('mouseleave', () => view.setHover(null));
				return b;
			});
			p.append(
				el('h2', { textContent: 'Objects' }),
				el('div', { className: 'objects' }, ...rows),
				el('span', { className: 'note', textContent: 'Pick one here or on the tape to edit it.' }),
			);
		} else {
			p.append(
				el(
					'div',
					{ className: 'empty' },
					el('strong', { textContent: 'The label is empty' }),
					el('span', { textContent: 'Add text or an image to start.' }),
				),
			);
		}
		return;
	}

	if (it.kind === 'text') {
		const ta = el('textarea', { id: 'text', value: it.text, placeholder: 'Type the label text' });
		ta.addEventListener('input', () => {
			it.text = ta.value;
			refresh(`text:${it.id}`);
		});
		const size = numberField(
			'Size (dots)',
			it.size,
			(v) => {
				it.size = Math.max(4, Math.round(v));
				it.fit = null;
			},
			{ min: '4', step: '1' },
		);
		const presets = seg(
			sizePresets.map(({ preset, text, share }) => ({
				html: text,
				title: `${Math.round(share * 100)}% of the tape height`,
				pressed: () => it.fit === preset,
				click: () => (it.fit = preset),
			})),
		);
		syncProps = () => {
			if (document.activeElement !== size.input) size.input.value = String(it.size);
			presets.sync();
		};
		const style = seg([
			{ html: '<b>B</b>', title: 'Bold', pressed: () => it.bold, click: () => (it.bold = !it.bold) },
			{ html: '<i style="font-family:Georgia,serif">I</i>', title: 'Italic', pressed: () => it.italic, click: () => (it.italic = !it.italic) },
		]);
		p.append(
			panelHead('Text', it),
			ta,
			...fontControls(it),
			el('div', { className: 'pair' }, size.field, el('div', { className: 'field' }, el('span', { className: 'lbl', textContent: 'Style' }), style)),
			presets,
		);
	} else {
		const img = it as ImageItem;
		const scale = numberField('Scale (%)', Math.round(img.scale * 100), (v) => (img.scale = Math.max(1, v) / 100), {
			min: '1',
			step: '1',
		});
		const fit = iconButton(icons.fitY, 'Fit to tape', 'btn', () => {
			img.scale = label.heightPx / img.image.height;
			scale.input.value = String(Math.round(img.scale * 100));
			img.dy = 0;
			refresh();
		});
		p.append(
			panelHead('Image', it),
			el('div', { className: 'thumb' }, thumbnail(img.image), el('span', { textContent: `${img.name} · ${img.image.width} × ${img.image.height} px` })),
			scale.field,
			switchField('Invert', img.invert, (v) => (img.invert = v)),
			el('div', { className: 'row' }, fit),
		);
	}
}

// ---------------------------------------------------------------- printer

let printer: Printer | null = null;
let busy = false;
/** The device serving this page, if it is served by one: it prints instead of WebUSB and Web Serial */
let device: Device | null = null;
let deviceStatus: DeviceStatus | null = null;

type ConnState = 'idle' | 'ok' | 'error' | 'busy';

function showConn(title: string, detail: string, state: ConnState) {
	ui.connTitle.textContent = title;
	ui.connDetail.textContent = detail;
	ui.conn.dataset.state = state;
}

function updateButtons() {
	if (device) {
		updateDeviceButtons(device);
		return;
	}
	const connected = printer !== null;
	ui.connectUsb.hidden = ui.connectBt.hidden = ui.model.hidden = connected;
	ui.refresh.hidden = ui.disconnect.hidden = !connected;
	ui.swatch.hidden = !connected || !printer?.status;
	ui.connectUsb.disabled = busy || !navigator.usb;
	ui.connectBt.disabled = busy || !navigator.serial;
	ui.refresh.disabled = ui.disconnect.disabled = busy;
	// with a printer, the tape width is the one it reports as loaded
	const reported = connected && !!printer?.status;
	ui.tape.disabled = reported;
	ui.tape.title = reported ? 'The tape loaded in the printer' : 'Tape width';
	ui.print.disabled = busy || !connected;
	ui.print.innerHTML = `${icons.printer}<span>Print label</span>`;
	ui.print.title = connected ? '' : 'Connect a printer first';
	if (busy) ui.conn.dataset.state = 'busy';
}

function updateDeviceButtons(_d: Device) {
	ui.connectUsb.hidden = ui.connectBt.hidden = ui.model.hidden = ui.disconnect.hidden = true;
	ui.refresh.hidden = false;
	// older firmware does not send features, and has the setup page
	ui.deviceSettings.hidden = !(deviceStatus?.features ?? ['setup']).includes('setup');
	ui.refresh.disabled = busy;
	ui.swatch.hidden = !deviceStatus?.tape;
	const reported = !!deviceStatus?.tape;
	ui.tape.disabled = reported;
	ui.tape.title = reported ? 'The tape loaded in the printer' : 'Tape width';
	ui.print.disabled = busy;
	ui.print.innerHTML = `${icons.printer}<span>Print label</span>`;
	ui.print.title = '';
	if (busy) ui.conn.dataset.state = 'busy';
}

async function run(what: string, fn: () => Promise<void>) {
	if (busy) return;
	busy = true;
	const before = ui.conn.dataset.state as ConnState;
	updateButtons();
	try {
		await fn();
		if (ui.conn.dataset.state === 'busy') ui.conn.dataset.state = before;
	} catch (e) {
		ui.conn.dataset.state = before;
		// the user closing the device chooser is not an error
		if ((e as Error).name !== 'NotFoundError') {
			const msg = (e as Error).message;
			log(`${what} failed: ${msg}`);
			showConn(ui.connTitle.textContent ?? '', `${what} failed: ${msg}`, 'error');
		}
	} finally {
		busy = false;
		updateButtons();
	}
}

function connTitle(pr: Printer) {
	return `${pr.model.name} · ${pr.transport.kind === 'usb' ? 'USB' : 'Bluetooth'}`;
}

async function readStatus() {
	const pr = printer!;
	await pr.init();
	const st = await pr.getStatus();
	showConn(connTitle(pr), describeStatus(st), st.errors.length ? 'error' : 'ok');
	log(`Status: ${hex(st.raw)}`);
	if (tapeByMm(st.mediaWidthMm) && st.mediaWidthMm !== label.tapeMm) setTape(st.mediaWidthMm);
	view.tapeColor = TAPE_COLORS[st.tapeColor]?.[1] ?? '#ffffff';
	view.inkColor = TEXT_COLORS[st.textColor]?.[1] ?? '#000000';
	ui.swatch.style.background = view.tapeColor;
	(ui.swatch.firstElementChild as HTMLElement).style.background = view.inkColor;
	refresh();
}

async function attach(t: Transport, pid: number) {
	const model = modelByPid(pid);
	if (!model) {
		await t.close();
		throw new Error(`Unsupported printer (USB product ID 0x${pid.toString(16)})`);
	}
	ui.model.value = String(pid);
	printer = new Printer(t, model);
	syncLeader();
	t.onLost = (reason) => {
		log(reason);
		printer = null;
		showConn('No printer', reason, 'error');
		updateButtons();
	};
	log(`Connected to ${connTitle(printer)}`);
	await readStatus();
}

ui.connectUsb.addEventListener('click', () =>
	run('Connect', async () => {
		const t = await UsbTransport.request(MODELS.map((m) => ({ vendorId: BROTHER_VID, productId: m.pid })));
		await attach(t, t.productId);
	}),
);

ui.connectBt.addEventListener('click', () =>
	run('Connect', async () => {
		// a Bluetooth serial port does not say which model it is: use the selection
		const t = await SerialTransport.request();
		await attach(t, Number(ui.model.value));
	}),
);

ui.refresh.addEventListener('click', () => run('Status', device ? refreshDevice : readStatus));

ui.disconnect.addEventListener('click', () =>
	run('Disconnect', async () => {
		const pr = printer;
		printer = null;
		await pr?.transport.close();
		showConn('No printer', 'Connect a PT-P710BT or PT-D610BT', 'idle');
		log('Disconnected');
	}),
);

navigator.usb?.addEventListener('disconnect', (e) => {
	const t = printer?.transport;
	if (t instanceof UsbTransport && (e as USBConnectionEvent).device === t.usbDevice) {
		t.onLost = undefined;
		void t.close();
		printer = null;
		showConn('No printer', 'The printer was unplugged', 'error');
		log('Printer unplugged');
		updateButtons();
	}
});

const clampCopies = (n: number) => Math.min(99, Math.max(1, Math.round(n) || 1));
ui.copiesDown.addEventListener('click', () => (ui.copies.value = String(clampCopies(Number(ui.copies.value) - 1))));
ui.copiesUp.addEventListener('click', () => (ui.copies.value = String(clampCopies(Number(ui.copies.value) + 1))));

ui.print.addEventListener('click', () =>
	run('Print', async () => {
		// the printer's own start offset, made up for: see Model.startShiftMm
		const bm = shiftStart(label.render(), mmToDots(currentModel().startShiftMm));
		const copies = clampCopies(Number(ui.copies.value));
		if (device) {
			await printOnDevice(device, bm, copies);
			return;
		}
		const pr = printer!;
		// the padding is part of the image, so the printer adds next to nothing:
		// 1 dot, as the PT-D460BT family setup does (0 can leave black on the next label)
		await pr.print(bm, { copies, chain: ui.chain.checked, precut: ui.precut.checked, feed: 1 }, (msg) => {
			log(msg);
			ui.connDetail.textContent = msg;
		});
		log(`Sent ${copies} × ${bm.width} raster lines`);
		showConn(connTitle(pr), describeStatus(pr.status!), 'ok');
	}),
);

// ---------------------------------------------------------------- device

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describeDevice(s: DeviceStatus): { title: string; detail: string; state: ConnState } {
	const title = `${s.model ?? 'Printer'} · ${s.hostname}.local`;
	if (!s.tape) {
		if (s.printerBusy) return { title, detail: 'Connecting to the printer…', state: 'busy' };
		if (s.printerError) return { title, detail: s.printerError, state: 'error' };
		return { title, detail: 'Printer not connected: turn it on, then read its status again', state: 'idle' };
	}
	const tape = tapeByMm(s.tape.widthMm)?.label ?? `${s.tape.widthMm} mm`;
	const bg = TAPE_COLORS[s.tape.tapeColor]?.[0] ?? `color 0x${s.tape.tapeColor.toString(16)}`;
	const ink = TEXT_COLORS[s.tape.textColor]?.[0] ?? `color 0x${s.tape.textColor.toString(16)}`;
	let detail = `${tape} ${s.tape.media}, ${ink} on ${bg} · ${s.errors.length ? `error: ${s.errors.join(', ')}` : 'ready'}`;
	if (!s.connected && s.statusAge !== null) detail += ` · read ${formatAge(s.statusAge)} ago`;
	return { title, detail, state: s.errors.length ? 'error' : 'ok' };
}

function formatAge(seconds: number) {
	if (seconds < 90) return `${Math.round(seconds)} s`;
	if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
	return `${Math.round(seconds / 3600)} h`;
}

/** Show the device's printer and take its tape and colors for the design */
function applyDeviceStatus(s: DeviceStatus) {
	const before = JSON.stringify(deviceStatus?.tape ?? null) + deviceStatus?.model;
	deviceStatus = s;
	const d = describeDevice(s);
	showConn(d.title, d.detail, d.state);
	if (JSON.stringify(s.tape ?? null) + s.model === before) {
		updateButtons();
		return;
	}
	if (s.tape) {
		log(`Printer: ${d.detail}`);
		if (tapeByMm(s.tape.widthMm) && s.tape.widthMm !== label.tapeMm) setTape(s.tape.widthMm);
		view.tapeColor = TAPE_COLORS[s.tape.tapeColor]?.[1] ?? '#ffffff';
		view.inkColor = TEXT_COLORS[s.tape.textColor]?.[1] ?? '#000000';
		ui.swatch.style.background = view.tapeColor;
		(ui.swatch.firstElementChild as HTMLElement).style.background = view.inkColor;
	}
	syncLeader();
	refresh();
	updateButtons();
}

/** Ask the device to read the printer again, and wait for a fresh status */
async function refreshDevice() {
	const d = device!;
	await d.refresh();
	// connecting over Bluetooth can take the device up to about 20 seconds
	for (let i = 0; i < 25; ++i) {
		await sleep(1000);
		const s = await d.status();
		if (s.printerBusy) {
			applyDeviceStatus(s);
			continue;
		}
		if (s.statusAge !== null && s.statusAge < 3) {
			applyDeviceStatus(s);
			return;
		}
		if (s.printerError) {
			applyDeviceStatus(s);
			throw new Error(s.printerError);
		}
	}
	applyDeviceStatus(await d.status());
	if (!deviceStatus?.connected) throw new Error('the printer did not answer');
}

async function printOnDevice(d: Device, bm: ReturnType<Label['render']>, copies: number) {
	const id = await d.print(bm, { copies, chain: ui.chain.checked, precut: ui.precut.checked });
	log(`Sent ${bm.width} raster lines to the device (job ${id})`);
	const s = await d.waitForJob(id, (job) => {
		const msg = job.state === 'queued' ? 'Waiting for the printer' : `Printing ${job.copy} of ${job.copies}`;
		log(msg);
		ui.connDetail.textContent = msg;
	});
	log(`Printed ${copies} × ${bm.width} raster lines`);
	applyDeviceStatus(s);
}

/** Keep the printer's state current while the page is open */
async function pollDevice() {
	if (!device || busy || document.hidden) return;
	try {
		applyDeviceStatus(await device.status());
	} catch (e) {
		showConn('Device not answering', (e as Error).message, 'error');
	}
}

/** Have the device read the printer again when someone looks at the page:
    when it loads, and when it is shown or focused again (at most every
    10 s), so a cassette changed in the meantime shows up. The device does
    not read it on a timer, so the printer can turn itself off. */
let lookedAt = -Infinity;
async function deviceLook() {
	if (!device || busy || document.hidden) return;
	if (performance.now() - lookedAt < 10_000) {
		await pollDevice();
		return;
	}
	lookedAt = performance.now();
	try {
		await device.refresh();
	} catch {
		/* the status poll shows what is wrong */
	}
	// over USB the read takes a moment; a Bluetooth connection, which takes
	// longer, shows up in the 5 s status poll
	await sleep(1000);
	await pollDevice();
}

ui.savePng.addEventListener('click', async () => {
	const blob = await bitmapToPng(label.render());
	const a = el('a', { href: URL.createObjectURL(blob), download: 'label.png' });
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
});

// ---------------------------------------------------------------- start

showConn('No printer', 'Looking for printers…', 'idle');
syncLeader();
setTape(label.tapeMm);
addText(); // start with one text item to edit
view.autoZoom(stageWidth());
refresh();
history.reset(); // the starting design is not a step to undo
showUndo();
updateButtons();

// served by the device: print through it; otherwise WebUSB and Web Serial
device = await Device.detect();
if (device) {
	log('Printing through the device serving this page');
	await pollDevice();
	void deviceLook();
	setInterval(pollDevice, 5000);
	document.addEventListener('visibilitychange', () => void (document.hidden ? undefined : deviceLook()));
	window.addEventListener('focus', () => void deviceLook());
} else if (!navigator.usb && !navigator.serial) {
	showConn('No printer', 'This browser cannot reach printers: use desktop Chrome or Edge. You can still design and save PNGs.', 'error');
} else {
	showConn('No printer', 'Connect a PT-P710BT or PT-D610BT', 'idle');
}
updateButtons();

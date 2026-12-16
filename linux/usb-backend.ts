// The printer as the web service sees it, on Linux over USB: the Linux
// counterpart of the firmware's printer_service.c.
//
// - Looks for the printer every 2 s (in sysfs: no printer I/O), and reads
//   its status when it appears. The printer turns itself off when idle,
//   and its device node goes away.
// - Reads the status again only when asked (POST /api/printer/refresh) and
//   before each job, not on a timer, so the printer can turn itself off. The
//   page asks when someone looks at it: when it loads, and when it is shown
//   or focused again.
// - Runs one printer operation at a time: a status read or a print job.

import { hostname, networkInterfaces } from 'node:os';
import { ApiError, type Backend, type PrintRequest } from '../api/router';
import type { DeviceJob, DeviceStatus } from '../api/types';
import { Printer, describeStatus, tapeByMm, type Model, type Status } from '../src/printer';
import { findPrinter, type FoundPrinter } from './find-printer';
import { UsblpTransport } from './usblp-transport';

const WATCH_MS = 2000;
const STATUS_TIMEOUT_MS = 3000;
const FEED_DOTS = 1; // the padding is part of the image, as the label editor sends it
const NO_PRINTER = 'No printer on USB: plug in the printer and turn it on';

/** What went wrong, for the user */
function describeError(e: unknown, path: string): string {
	const err = e as NodeJS.ErrnoException;
	switch (err.code) {
		case 'EACCES':
		case 'EPERM':
			return `No permission to use ${path}: the service needs to be in the lp group`;
		case 'EBUSY':
			return `${path} is in use by another program`;
		case 'ENOENT':
		case 'ENODEV':
		case 'ENXIO':
			return NO_PRINTER;
		default:
			return err.message ?? String(e);
	}
}

/** The computer's first network address, or '' if it cannot be read (the
    list comes over a netlink socket, which a sandbox can forbid) */
function firstIPv4(): string {
	try {
		for (const list of Object.values(networkInterfaces())) {
			for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
		}
	} catch {
		/* not allowed */
	}
	return '';
}

export class UsbBackend implements Backend {
	private found: FoundPrinter | null = null;
	/** the last printer seen, for its name while it is off */
	private model: Model | null = null;
	private st: Status | null = null;
	private stTime = 0;
	private busy = false;
	private error: string | null = NO_PRINTER;
	private job: DeviceJob | null = null;
	private nextId = 1;
	private refreshQueued = false;
	/** printer operations, one after another */
	private queue: Promise<void> = Promise.resolve();
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(
		private readonly devicePath: string | undefined,
		private readonly version: string,
		private readonly log: (msg: string) => void,
	) {}

	start() {
		void this.watch();
		this.timer = setInterval(() => void this.watch(), WATCH_MS);
	}

	/** Stop looking for the printer, and wait for the operation under way */
	async stop() {
		clearInterval(this.timer);
		await this.queue;
	}

	private enqueue(task: () => Promise<void>) {
		this.queue = this.queue.then(task).catch((e) => this.log(`Internal error: ${(e as Error).stack ?? e}`));
	}

	private async watch() {
		let f: FoundPrinter | null;
		let why: string | null = null;
		try {
			f = await findPrinter(this.devicePath);
		} catch (e) {
			f = null;
			why = (e as Error).message;
		}
		const was = this.found;
		if (f && (!was || was.path !== f.path || was.model !== f.model)) {
			this.found = f;
			this.model = f.model;
			this.log(`Printer: ${f.model.name} on ${f.path}`);
			this.refresh();
		} else if (!f && (was || (why && why !== this.error))) {
			this.found = null;
			this.error = why ?? NO_PRINTER;
			this.log(why ? `Printer: ${why}` : 'Printer: gone (turned off or unplugged)');
		}
	}

	/** Keep a status read from the printer */
	private keep(st: Status) {
		const changed = !this.st || this.st.raw.join() !== st.raw.join();
		this.st = st;
		this.stTime = Date.now();
		this.error = null;
		if (changed) this.log(`Printer: ${describeStatus(st)}`);
	}

	refresh() {
		if (this.refreshQueued) return;
		this.refreshQueued = true;
		this.busy = !!this.found;
		this.enqueue(async () => {
			this.refreshQueued = false;
			await this.readStatus();
		});
	}

	private async readStatus() {
		const f = this.found;
		if (!f) {
			this.busy = false;
			return;
		}
		this.busy = true;
		let t: UsblpTransport | null = null;
		try {
			t = await UsblpTransport.open(f.path, f.model.pid);
			const p = new Printer(t, f.model);
			await p.init();
			this.keep(await p.getStatus(STATUS_TIMEOUT_MS));
		} catch (e) {
			this.error = describeError(e, f.path);
			this.log(`Printer: ${this.error}`);
		} finally {
			await t?.close();
			this.busy = false;
		}
	}

	status(): DeviceStatus {
		const model = this.found?.model ?? this.model;
		const st = this.st;
		return {
			mode: 'connected',
			ssid: '',
			hostname: hostname().split('.')[0],
			ip: firstIPv4(),
			firmware: `linux ${this.version}`,
			features: [],
			connected: !!this.found,
			printerBusy: this.busy,
			model: model?.name ?? null,
			tape:
				st && model
					? {
							widthMm: st.mediaWidthMm,
							px: Math.min(tapeByMm(st.mediaWidthMm)?.px ?? 0, model.maxPx),
							media: st.mediaType,
							tapeColor: st.tapeColor,
							textColor: st.textColor,
						}
					: null,
			statusAge: st ? Math.round((Date.now() - this.stTime) / 1000) : null,
			errors: st?.errors ?? [],
			printerError: this.error,
			job: this.job,
		};
	}

	print(req: PrintRequest): number {
		if (this.job && (this.job.state === 'queued' || this.job.state === 'printing'))
			throw new ApiError(409, 'A label is already printing');
		if (!this.found) throw new ApiError(409, this.error ?? NO_PRINTER);
		// what the last status says; the job reads it again before printing
		const st = this.st;
		if (st) {
			if (st.errors.length) throw new ApiError(409, `Printer reports: ${st.errors.join(', ')}`);
			const px = Math.min(tapeByMm(st.mediaWidthMm)?.px ?? 0, this.found.model.maxPx);
			if (px && req.bitmap.height !== px)
				throw new ApiError(
					409,
					`The label is ${req.bitmap.height} dots high, but the loaded ${st.mediaWidthMm} mm tape needs ${px}`,
				);
		}
		const job: DeviceJob = { id: this.nextId++, state: 'queued', copy: 0, copies: req.copies, error: null };
		this.job = job;
		this.enqueue(() => this.run(job, req));
		return job.id;
	}

	private async run(job: DeviceJob, req: PrintRequest) {
		const { width, height } = req.bitmap;
		this.log(`Print job ${job.id}: ${width} lines, ${height} dots, ${req.copies} cop${req.copies === 1 ? 'y' : 'ies'}`);
		const f = this.found;
		if (!f) {
			job.state = 'failed';
			job.error = this.error ?? NO_PRINTER;
			this.log(`Print job ${job.id}: ${job.error}`);
			return;
		}
		const t0 = Date.now();
		let t: UsblpTransport | null = null;
		try {
			t = await UsblpTransport.open(f.path, f.model.pid);
			job.state = 'printing';
			const p = new Printer(t, f.model);
			try {
				const opt = { copies: req.copies, chain: req.chain, precut: req.precut, feed: FEED_DOTS };
				await p.print(req.bitmap, opt, (_msg, copy, copies) => {
					job.copy = copy;
					job.copies = copies;
				});
				await t.flush();
			} finally {
				if (p.status) this.keep(p.status);
			}
			job.state = 'done';
			this.log(`Print job ${job.id}: sent in ${Date.now() - t0} ms`);
		} catch (e) {
			job.state = 'failed';
			job.error = describeError(e, f.path);
			this.log(`Print job ${job.id}: ${job.error}`);
		} finally {
			await t?.close();
		}
	}
}

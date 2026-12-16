// A P-Touch Label Studio device (the pico2w firmware, or the Linux USB
// service in linux/): when a device serves this page, the page prints
// through its web service (api/types.ts) instead of WebUSB or Web Serial.
// The device drives the printer itself.

import type { DeviceJob, DevicePrintOptions, DeviceStatus } from '../api/types';
import type { Bitmap } from './printer';

export type { DeviceJob, DevicePrintOptions, DeviceStatus, DeviceTape } from '../api/types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const r = await fetch(path, { cache: 'no-store', ...init });
	const data = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error((data as { error?: string }).error ?? `The device answered ${r.status}`);
	return data as T;
}

/** The bitmap as the device takes it: one raster line per column along the
    tape, each ceil(height / 8) bytes, bit 7 of the first byte at the top edge */
export function packLines(bm: Bitmap): Uint8Array<ArrayBuffer> {
	const per = Math.ceil(bm.height / 8);
	const out = new Uint8Array(bm.width * per);
	for (let y = 0; y < bm.height; ++y) {
		const row = y * bm.width;
		const byte = y >> 3;
		const bit = 0x80 >> (y & 7);
		for (let x = 0; x < bm.width; ++x) if (bm.bits[row + x]) out[x * per + byte] |= bit;
	}
	return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Device {
	/** The device serving this page, or null if the page is not served by one */
	static async detect(): Promise<Device | null> {
		if (!location.protocol.startsWith('http')) return null;
		try {
			const r = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
			if (!r.ok || !r.headers.get('content-type')?.includes('application/json')) return null;
			const s = (await r.json()) as Partial<DeviceStatus>;
			return typeof s.firmware === 'string' && typeof s.mode === 'string' ? new Device() : null;
		} catch {
			return null;
		}
	}

	status(): Promise<DeviceStatus> {
		return request<DeviceStatus>('/api/status');
	}

	/** Ask the device to read the printer's status again (connecting to it if needed) */
	async refresh(): Promise<void> {
		await request('/api/printer/refresh', { method: 'POST' });
	}

	/** Send a label to print; returns the job's id */
	async print(bm: Bitmap, opt: DevicePrintOptions): Promise<number> {
		const q = new URLSearchParams({
			width: String(bm.width),
			height: String(bm.height),
			copies: String(opt.copies),
			chain: opt.chain ? '1' : '0',
			precut: opt.precut ? '1' : '0',
		});
		const r = await request<{ job: number }>(`/api/print?${q}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream' },
			body: packLines(bm),
		});
		return r.job;
	}

	/** Follow a job until it ends; throws if it fails */
	async waitForJob(id: number, progress: (job: DeviceJob) => void, timeoutMs = 5 * 60_000): Promise<DeviceStatus> {
		const until = performance.now() + timeoutMs;
		let last = '';
		while (performance.now() < until) {
			await sleep(500);
			let s: DeviceStatus;
			try {
				s = await this.status();
			} catch {
				continue; // a dropped request: try again
			}
			const job = s.job;
			if (!job || job.id !== id) continue;
			const key = `${job.state} ${job.copy}`;
			if (key !== last) {
				progress(job);
				last = key;
			}
			if (job.state === 'done') return s;
			if (job.state === 'failed') throw new Error(job.error ?? 'Printing failed');
		}
		throw new Error('The device did not finish the job in time');
	}
}

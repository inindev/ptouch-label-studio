// The device API: what a device that serves the label editor answers on
// /api. Two devices implement it: the pico2w firmware (in C) and the Linux
// USB service (linux/). The page (src/device.ts) is their client.

export interface DeviceTape {
	widthMm: number;
	px: number;
	media: string;
	tapeColor: number;
	textColor: number;
}

export interface DeviceJob {
	id: number;
	state: 'queued' | 'printing' | 'done' | 'failed';
	copy: number;
	copies: number;
	error: string | null;
}

export interface DeviceStatus {
	mode: 'connected' | 'setup' | 'starting';
	ssid: string;
	hostname: string;
	ip: string;
	firmware: string;
	/** What the device offers besides printing: "setup" is a configuration
	    page at /setup. Missing (firmware before the field) means ["setup"]. */
	features?: string[];
	connected: boolean;
	model: string | null;
	tape: DeviceTape | null;
	/** seconds since the printer's status was read; null if never */
	statusAge: number | null;
	errors: string[];
	/** connecting to the printer, or reading its status */
	printerBusy?: boolean;
	/** why the printer could not be reached the last time; null if it was */
	printerError?: string | null;
	job: DeviceJob | null;
}

export interface DevicePrintOptions {
	copies: number;
	chain: boolean;
	precut: boolean;
}

/** Longest label the devices take, in raster lines: about 1 m at 180 dpi */
export const MAX_LINES = 7100;
export const MAX_COPIES = 99;

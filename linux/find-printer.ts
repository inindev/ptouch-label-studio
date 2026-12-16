// Find the printer among the kernel's USB printer (usblp) devices:
// /dev/usb/lpN, with its USB IDs in /sys/class/usbmisc/lpN.

import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { BROTHER_VID, modelByPid, type Model } from '../src/printer';

export interface FoundPrinter {
	/** the device node, as given or /dev/usb/lpN */
	path: string;
	model: Model;
}

const SYSFS = '/sys/class/usbmisc';

/** A USB device attribute of lpN: idVendor, idProduct, serial, ... */
async function usbAttr(lp: string, name: string): Promise<string | null> {
	try {
		// device is the printer interface; its parent is the USB device
		return (await readFile(`${SYSFS}/${lp}/device/../${name}`, 'utf8')).trim();
	} catch {
		return null;
	}
}

async function identify(lp: string): Promise<Model | null> {
	const vid = parseInt((await usbAttr(lp, 'idVendor')) ?? '', 16);
	const pid = parseInt((await usbAttr(lp, 'idProduct')) ?? '', 16);
	return vid === BROTHER_VID ? (modelByPid(pid) ?? null) : null;
}

/** The printer at devicePath (a /dev/usb/lpN node or a link to one), or
    else the first supported printer found; null if there is none. Throws
    if devicePath is there but is not a supported printer. */
export async function findPrinter(devicePath?: string): Promise<FoundPrinter | null> {
	if (devicePath) {
		let lp: string;
		try {
			lp = basename(await realpath(devicePath));
		} catch {
			return null; // not there: turned off or unplugged
		}
		const model = await identify(lp);
		if (!model) throw new Error(`${devicePath} is not a PT-P710BT or PT-D610BT`);
		return { path: devicePath, model };
	}
	let names: string[];
	try {
		names = (await readdir(SYSFS)).filter((n) => /^lp\d+$/.test(n)).sort();
	} catch {
		return null; // no USB printer at all, or no usblp driver
	}
	for (const lp of names) {
		const model = await identify(lp);
		if (model) return { path: `/dev/usb/${lp}`, model };
	}
	return null;
}

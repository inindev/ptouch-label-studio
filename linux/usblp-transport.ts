// The printer over the Linux kernel's USB printer driver (usblp), as a
// Transport for the protocol in src/printer.ts: the same command bytes as
// WebUSB, written to and read from /dev/usb/lpN.
//
// A read with nothing waiting returns 0 bytes at once, so the read loop
// polls, every 20 ms, while the device is open. The backend keeps it open
// only for a status read or a print job.
//
// Writes are gathered (the protocol sends one small write per raster line)
// and written in blocks: when 16 KB are waiting, before a read, and on flush().

import { open, type FileHandle } from 'node:fs/promises';
import { BufferedInput, type Transport } from '../src/transport';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BLOCK = 16 * 1024;

export class UsblpTransport extends BufferedInput implements Transport {
	readonly kind = 'usb';
	readonly productId: number;
	private fh: FileHandle;
	private out: Uint8Array[] = [];
	private outBytes = 0;
	private reading: Promise<void>;
	private released = false;

	private constructor(fh: FileHandle, productId: number) {
		super();
		this.fh = fh;
		this.productId = productId;
		this.reading = this.readLoop();
	}

	static async open(path: string, productId: number): Promise<UsblpTransport> {
		return new UsblpTransport(await open(path, 'r+'), productId);
	}

	private async readLoop() {
		const buf = new Uint8Array(64);
		while (!this.closed) {
			try {
				const { bytesRead } = await this.fh.read(buf, 0, buf.length, null);
				if (bytesRead > 0) this.push(buf.slice(0, bytesRead));
				else await sleep(20);
			} catch (e) {
				this.lost(`USB read failed: ${(e as Error).message}`);
				return;
			}
		}
	}

	async send(data: Uint8Array) {
		if (this.closed) throw new Error('Not connected');
		this.out.push(data.slice());
		this.outBytes += data.length;
		if (this.outBytes >= BLOCK) await this.flush();
	}

	/** Write everything gathered so far */
	async flush() {
		if (this.outBytes === 0) return;
		const data = Buffer.concat(this.out);
		this.out = [];
		this.outBytes = 0;
		try {
			for (let off = 0; off < data.length; ) {
				const { bytesWritten } = await this.fh.write(data, off, data.length - off, null);
				off += bytesWritten;
			}
		} catch (e) {
			this.lost(`USB write failed: ${(e as Error).message}`);
			throw new Error(`USB write failed: ${(e as Error).message}`);
		}
	}

	override async receive(n: number, timeoutMs: number) {
		await this.flush();
		return super.receive(n, timeoutMs);
	}

	async close() {
		if (this.released) return;
		this.released = true;
		if (!this.closed) {
			try {
				await this.flush();
			} catch {
				/* the device is gone; close it anyway */
			}
		}
		this.closed = true;
		await this.reading;
		await this.fh.close().catch(() => {});
	}
}

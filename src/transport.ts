// Two ways to reach the printer, behind one interface:
//   - WebUSB over a USB cable, using the printer's bulk endpoints
//   - Web Serial over Bluetooth Classic, using the printer's Serial Port Profile
// Both carry exactly the same command bytes.

export interface Transport {
	readonly kind: 'usb' | 'bluetooth';
	/** USB product ID, used to identify the model; undefined over Bluetooth. */
	readonly productId?: number;
	send(data: Uint8Array): Promise<void>;
	/** Wait up to timeoutMs for n bytes; null on timeout or after close. */
	receive(n: number, timeoutMs: number): Promise<Uint8Array | null>;
	/** Drop anything received but not yet read (e.g. unsolicited status replies). */
	flushInput(): void;
	close(): Promise<void>;
	/** Called once if the connection goes away without close(). */
	onLost?: (reason: string) => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Input buffering shared by the transports (also the Linux service's, in
    linux/): a background loop pushes whatever arrives, receive() takes it out. */
export abstract class BufferedInput {
	private input: number[] = [];
	private wake: (() => void) | null = null;
	protected closed = false;
	onLost?: (reason: string) => void;

	protected push(data: Uint8Array) {
		for (const b of data) this.input.push(b);
		this.wake?.();
	}

	protected lost(reason: string) {
		if (this.closed) return;
		this.closed = true;
		this.wake?.();
		this.onLost?.(reason);
	}

	flushInput() {
		this.input = [];
	}

	async receive(n: number, timeoutMs: number): Promise<Uint8Array | null> {
		const deadline = performance.now() + timeoutMs;
		while (this.input.length < n) {
			const left = deadline - performance.now();
			if (left <= 0 || this.closed) return null;
			await new Promise<void>((resolve) => {
				const t = setTimeout(resolve, left);
				this.wake = () => {
					clearTimeout(t);
					resolve();
				};
			});
			this.wake = null;
		}
		return Uint8Array.from(this.input.splice(0, n));
	}
}

export class UsbTransport extends BufferedInput implements Transport {
	readonly kind = 'usb';

	private constructor(
		private device: USBDevice,
		private iface: number,
		private epIn: number,
		private epOut: number,
	) {
		super();
		void this.readLoop();
	}

	get productId() {
		return this.device.productId;
	}

	get usbDevice() {
		return this.device;
	}

	static async request(filters: USBDeviceFilter[]): Promise<UsbTransport> {
		const usb = navigator.usb;
		if (!usb) throw new Error('This browser has no WebUSB (use Chrome or Edge)');
		const device = await usb.requestDevice({ filters });
		await device.open();
		if (device.configuration === null) await device.selectConfiguration(1);
		const ifaces = device.configuration!.interfaces;
		// USB printer class is 7; fall back to the first interface
		const iface = ifaces.find((i) => i.alternate.interfaceClass === 7) ?? ifaces[0];
		const eps = iface.alternate.endpoints;
		const epIn = eps.find((e) => e.direction === 'in' && e.type === 'bulk');
		const epOut = eps.find((e) => e.direction === 'out' && e.type === 'bulk');
		if (!epIn || !epOut) {
			await device.close();
			throw new Error('Printer interface has no bulk endpoints');
		}
		try {
			await device.claimInterface(iface.interfaceNumber);
		} catch (e) {
			await device.close();
			throw new Error(
				`Could not claim the printer interface (${(e as Error).message}). ` +
					'On Linux, check the udev rule; on Windows the printer needs the WinUSB driver.',
			);
		}
		return new UsbTransport(device, iface.interfaceNumber, epIn.endpointNumber, epOut.endpointNumber);
	}

	private async readLoop() {
		while (!this.closed) {
			try {
				const r = await this.device.transferIn(this.epIn, 64);
				if (r.data && r.data.byteLength > 0) {
					this.push(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength));
				} else {
					await sleep(20); // some devices answer with empty packets
				}
			} catch (e) {
				this.lost(`USB read failed: ${(e as Error).message}`);
				return;
			}
		}
	}

	async send(data: Uint8Array) {
		if (this.closed) throw new Error('Not connected');
		const r = await this.device.transferOut(this.epOut, data);
		if (r.status !== 'ok' || r.bytesWritten !== data.length) {
			throw new Error(`USB write failed (${r.status}, ${r.bytesWritten} of ${data.length} bytes)`);
		}
	}

	async close() {
		this.closed = true;
		try {
			await this.device.releaseInterface(this.iface);
		} catch {
			/* already gone */
		}
		try {
			await this.device.close(); // also ends the pending transferIn
		} catch {
			/* already gone */
		}
	}
}

/** Bluetooth Serial Port Profile service class ID */
const SPP_UUID = '00001101-0000-1000-8000-00805f9b34fb';

export class SerialTransport extends BufferedInput implements Transport {
	readonly kind = 'bluetooth';
	readonly productId = undefined;
	private reader: ReadableStreamDefaultReader<Uint8Array>;
	private writer: WritableStreamDefaultWriter<Uint8Array>;

	private constructor(private port: SerialPort) {
		super();
		this.reader = port.readable!.getReader();
		this.writer = port.writable!.getWriter();
		void this.readLoop();
	}

	static async request(): Promise<SerialTransport> {
		const serial = navigator.serial;
		if (!serial) throw new Error('This browser has no Web Serial (use desktop Chrome or Edge)');
		const port = await serial.requestPort({
			filters: [{ bluetoothServiceClassId: SPP_UUID }],
			allowedBluetoothServiceClassIds: [SPP_UUID],
		});
		await port.open({ baudRate: 115200 }); // the speed is ignored over Bluetooth
		return new SerialTransport(port);
	}

	private async readLoop() {
		try {
			while (!this.closed) {
				const { value, done } = await this.reader.read();
				if (done) break;
				if (value) this.push(value);
			}
		} catch (e) {
			this.lost(`Bluetooth read failed: ${(e as Error).message}`);
			return;
		}
		this.lost('Bluetooth connection closed');
	}

	async send(data: Uint8Array) {
		if (this.closed) throw new Error('Not connected');
		await this.writer.write(data);
	}

	async close() {
		this.closed = true;
		try {
			await this.reader.cancel();
		} catch {
			/* already gone */
		}
		this.reader.releaseLock();
		this.writer.releaseLock();
		try {
			await this.port.close();
		} catch {
			/* already gone */
		}
	}
}

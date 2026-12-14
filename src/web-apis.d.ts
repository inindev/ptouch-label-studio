// The parts of WebUSB and Web Serial this page uses. TypeScript's DOM library
// does not include these APIs (they are Chrome and Edge only).

interface USBEndpoint {
	readonly endpointNumber: number;
	readonly direction: 'in' | 'out';
	readonly type: 'bulk' | 'interrupt' | 'isochronous';
	readonly packetSize: number;
}

interface USBAlternateInterface {
	readonly interfaceClass: number;
	readonly endpoints: USBEndpoint[];
}

interface USBInterface {
	readonly interfaceNumber: number;
	readonly alternate: USBAlternateInterface;
}

interface USBConfiguration {
	readonly configurationValue: number;
	readonly interfaces: USBInterface[];
}

interface USBInTransferResult {
	readonly data?: DataView;
	readonly status: 'ok' | 'stall' | 'babble';
}

interface USBOutTransferResult {
	readonly bytesWritten: number;
	readonly status: 'ok' | 'stall';
}

interface USBDevice {
	readonly vendorId: number;
	readonly productId: number;
	readonly productName?: string;
	readonly serialNumber?: string;
	readonly configuration: USBConfiguration | null;
	readonly opened: boolean;
	open(): Promise<void>;
	close(): Promise<void>;
	selectConfiguration(value: number): Promise<void>;
	claimInterface(interfaceNumber: number): Promise<void>;
	releaseInterface(interfaceNumber: number): Promise<void>;
	transferIn(endpointNumber: number, length: number): Promise<USBInTransferResult>;
	transferOut(endpointNumber: number, data: Uint8Array): Promise<USBOutTransferResult>;
}

interface USBDeviceFilter {
	vendorId?: number;
	productId?: number;
}

interface USBConnectionEvent extends Event {
	readonly device: USBDevice;
}

interface USB extends EventTarget {
	requestDevice(options: { filters: USBDeviceFilter[] }): Promise<USBDevice>;
	getDevices(): Promise<USBDevice[]>;
}

interface SerialPortFilter {
	bluetoothServiceClassId?: string;
}

interface SerialPortRequestOptions {
	filters?: SerialPortFilter[];
	allowedBluetoothServiceClassIds?: string[];
}

interface SerialPort extends EventTarget {
	readonly readable: ReadableStream<Uint8Array> | null;
	readonly writable: WritableStream<Uint8Array> | null;
	open(options: { baudRate: number }): Promise<void>;
	close(): Promise<void>;
}

interface Serial extends EventTarget {
	requestPort(options?: SerialPortRequestOptions): Promise<SerialPort>;
}

interface Navigator {
	readonly usb?: USB;
	readonly serial?: Serial;
}

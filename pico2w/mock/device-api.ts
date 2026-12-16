// A mock of the device's web service for the Vite dev server, to develop
// the label editor's device mode without the board:
//   npm run dev:device
// It answers like the firmware (see pico2w/plan.md, "Web service"), prints
// nothing, and keeps the last label it was sent.
//
// Extra endpoints for tests:
//   POST /api/mock/state   JSON: any of connected, model, widthMm, errors, failNext,
//                          pairFails (the next pairing fails)
//   GET  /api/mock/last    the last print request: query and body (base64)

import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { ApiError, handleApi, json, readBody, type Backend } from '../../api/router.ts';
import type { DeviceStatus } from '../../api/types.ts';

const TAPE_PX: Record<number, number> = { 4: 24, 6: 32, 9: 52, 12: 76, 18: 120, 24: 128 };
const COPY_MS = 1500; // how long the mock takes to "print" one copy
const SCAN_MS = 3000; // a Bluetooth scan
const PAIR_MS = 1500; // pairing

interface BtDevice {
	addr: string;
	name: string;
	rssi: number;
	model: string | null;
}

const BT_IN_RANGE: BtDevice[] = [
	{ addr: '00:80:77:31:01:07', name: 'PT-P710BT0107', rssi: -48, model: 'PT-P710BT' },
	{ addr: '00:80:77:52:22:10', name: 'PT-D610BT2210', rssi: -71, model: 'PT-D610BT' },
	{ addr: '3C:22:FB:00:11:22', name: 'Living room speaker', rssi: -60, model: null },
];

interface Job {
	id: number;
	state: 'queued' | 'printing' | 'done' | 'failed';
	copy: number;
	copies: number;
	error: string | null;
}

export function mockDevice(): Plugin {
	const state = {
		connected: true,
		model: 'PT-P710BT',
		widthMm: 12,
		errors: [] as string[],
		failNext: false,
		readAt: Date.now(),
		hostname: 'ptouch',
		ssid: 'HomeNet',
		paired: { addr: '00:80:77:31:01:07', name: 'PT-P710BT0107', model: 'PT-P710BT' } as BtDevice | null,
		pairFails: false,
	};
	const bt = {
		scanningUntil: 0,
		devices: [] as BtDevice[],
		pairing: { state: 'idle', addr: '', error: null as string | null },
	};
	let job: Job | null = null;
	let nextId = 1;
	let last: { query: Record<string, string>; body: string } | null = null;

	const status = (): DeviceStatus & Record<string, unknown> => ({
		mode: 'connected',
		ssid: state.ssid,
		hostname: state.hostname,
		ip: '192.0.2.10',
		rssi: -52,
		apSsid: '',
		joinError: '',
		uptime: Math.round(process.uptime()),
		firmware: 'mock',
		features: ['setup'],
		connected: state.connected,
		model: state.connected || state.readAt ? state.model : null,
		tape: state.connected
			? { widthMm: state.widthMm, px: TAPE_PX[state.widthMm] ?? 0, media: 'Laminated tape', tapeColor: 0x01, textColor: 0x08 }
			: null,
		statusAge: state.connected ? Math.round((Date.now() - state.readAt) / 1000) : null,
		errors: state.errors,
		printerBusy: false,
		printerError: state.paired ? null : 'No printer is paired: pair one on the setup page.',
		job,
	});

	const btDevices = () => {
		const scanning = Date.now() < bt.scanningUntil;
		return {
			ready: true,
			scanning,
			devices: scanning ? [] : bt.devices,
			pairing: bt.pairing,
			paired: state.paired && { addr: state.paired.addr, name: state.paired.name, model: state.paired.model },
		};
	};

	function run(j: Job) {
		const fail = state.failNext;
		state.failNext = false;
		setTimeout(() => {
			j.state = 'printing';
			const step = () => {
				if (fail) {
					j.state = 'failed';
					j.error = 'cover open';
					return;
				}
				if (j.copy === j.copies) {
					j.state = 'done';
					return;
				}
				j.copy += 1;
				setTimeout(step, COPY_MS);
			};
			step();
		}, 300);
	}

	const backend: Backend = {
		status,
		refresh() {
			if (state.connected) state.readAt = Date.now();
		},
		print(req) {
			const { height } = req.bitmap;
			if (job && (job.state === 'queued' || job.state === 'printing')) throw new ApiError(409, 'A label is already printing');
			if (!state.connected) throw new ApiError(409, 'The printer is not connected');
			if (state.errors.length) throw new ApiError(409, `Printer reports: ${state.errors.join(', ')}`);
			const px = TAPE_PX[state.widthMm];
			if (height !== px) throw new ApiError(409, `The label is ${height} dots high, but the loaded ${state.widthMm} mm tape needs ${px}`);
			last = { query: req.query, body: req.body.toString('base64') };
			job = { id: nextId++, state: 'queued', copy: 0, copies: req.copies, error: null };
			run(job);
			return job.id;
		},
	};

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
		const url = new URL(req.url ?? '/', 'http://device');
		const path = url.pathname;
		const method = req.method ?? 'GET';

		if (path === '/setup' && method === 'GET') {
			const file = fileURLToPath(new URL('../web/setup.html', import.meta.url));
			res.setHeader('Content-Type', 'text/html; charset=utf-8');
			res.end(readFileSync(file));
			return true;
		}
		if (!path.startsWith('/api/')) return false;

		if (method === 'GET' && path === '/api/config')
			return json(res, 200, { ssid: state.ssid, hasPassword: true, hostname: state.hostname, btPrinter: btDevices().paired }), true;
		if (method === 'GET' && path === '/api/bt/devices') return json(res, 200, btDevices()), true;
		if (method === 'GET' && path === '/api/wifi/networks')
			return json(res, 200, { scanning: false, networks: [{ ssid: state.ssid, rssi: -52, channel: 6, security: 'WPA2/3' }] }), true;
		if (method === 'GET' && path === '/api/mock/last') return json(res, 200, last), true;

		if (await handleApi(backend, req, res)) return true;

		const body = await readBody(req);
		if (method === 'POST' && path === '/api/bt/scan') {
			if (bt.pairing.state === 'pairing') return json(res, 409, { error: 'Bluetooth is busy; try again in a few seconds.' }), true;
			bt.scanningUntil = Date.now() + SCAN_MS;
			bt.devices = BT_IN_RANGE;
			return json(res, 200, { ok: true }), true;
		}
		if (method === 'POST' && path === '/api/bt/pair') {
			const addr = new URLSearchParams(body.toString()).get('addr') ?? '';
			const d = bt.devices.find((x) => x.addr === addr);
			if (!d) return json(res, 400, { error: 'That printer is not in the list: scan again.' }), true;
			if (!d.model) return json(res, 400, { error: 'That device is not a printer this firmware knows.' }), true;
			const fails = state.pairFails;
			state.pairFails = false;
			bt.pairing = { state: 'pairing', addr, error: null };
			setTimeout(() => {
				if (fails) {
					bt.pairing = { state: 'failed', addr, error: 'Pairing failed: the printer did not answer. Is it on and in range?' };
					return;
				}
				bt.pairing = { state: 'done', addr, error: null };
				state.paired = d;
				state.model = d.model!;
				state.readAt = Date.now();
			}, PAIR_MS);
			return json(res, 200, { ok: true }), true;
		}
		if (method === 'POST' && path === '/api/bt/forget') {
			state.paired = null;
			state.connected = false;
			return json(res, 200, { ok: true }), true;
		}
		if (method === 'POST' && path === '/api/mock/state') {
			Object.assign(state, JSON.parse(body.toString() || '{}'));
			if (state.connected) state.readAt = Date.now();
			return json(res, 200, status()), true;
		}
		if (method === 'POST' && (path === '/api/config' || path === '/api/restart' || path === '/api/wifi/scan'))
			return json(res, 200, { ok: true }), true;
		return json(res, 404, { error: 'not found' }), true;
	}

	return {
		name: 'ptouch-mock-device',
		apply: 'serve',
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				handle(req, res)
					.then((done) => done || next())
					.catch(next);
			});
			server.config.logger.info('  Mock device API on /api and /setup (pico2w/mock/device-api.ts)');
		},
	};
}

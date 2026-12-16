// The printing part of the device API, over node:http, for the two devices
// written in TypeScript: the Linux USB service (linux/) and the mock of the
// pico2w firmware that the Vite dev server runs. The firmware answers the
// same requests in C (pico2w/src/http_api.c).
//
//   GET  /api/status           DeviceStatus
//   POST /api/printer/refresh  read the printer's status again
//   POST /api/print            a label: query width, height, copies, chain,
//                              precut; body as packLines() makes it.
//                              202 { ok, job }

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Bitmap } from '../src/printer';
import { MAX_COPIES, MAX_LINES, type DeviceStatus } from './types.ts';

export interface PrintRequest {
	bitmap: Bitmap;
	copies: number;
	chain: boolean;
	precut: boolean;
	/** the query, as sent */
	query: Record<string, string>;
	/** the body, as sent */
	body: Buffer;
}

/** An error to answer with: HTTP status and a message for the user */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface Backend {
	status(): DeviceStatus;
	/** Start reading the printer's status; the result shows in status() */
	refresh(): void;
	/** Take a print job, or throw ApiError; returns the job's id */
	print(req: PrintRequest): number;
}

export function readBody(req: IncomingMessage, limit = 4 << 20): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (c: Buffer) => {
			size += c.length;
			if (size > limit) {
				reject(new ApiError(413, 'The request is too large'));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

export function json(res: ServerResponse, status: number, body: unknown) {
	res.statusCode = status;
	res.setHeader('Content-Type', 'application/json');
	res.setHeader('Cache-Control', 'no-store');
	res.end(JSON.stringify(body));
}

/** The bitmap from the lines packLines() made: one raster line per column
    along the tape, ceil(height / 8) bytes each, bit 7 of the first byte at
    the top edge */
export function unpackLines(lines: Uint8Array, width: number, height: number): Bitmap {
	const per = Math.ceil(height / 8);
	const bits = new Uint8Array(width * height);
	for (let x = 0; x < width; ++x) {
		for (let y = 0; y < height; ++y) {
			if (lines[x * per + (y >> 3)] & (0x80 >> (y & 7))) bits[y * width + x] = 1;
		}
	}
	return { width, height, bits };
}

/** Check a print request's query and body, as the firmware does */
export function parsePrintRequest(query: URLSearchParams, body: Buffer): PrintRequest {
	const num = (name: string, fallback?: number) => {
		const v = query.get(name);
		if (v === null || v === '') return fallback ?? NaN;
		return /^\d+$/.test(v) ? Number(v) : NaN;
	};
	const width = num('width');
	const height = num('height');
	const copies = num('copies', 1);
	const chain = num('chain', 0);
	const precut = num('precut', 0);
	if (!(width >= 1) || !(height >= 1 && height <= 128)) throw new ApiError(400, 'width and height are needed');
	if (!(copies >= 1 && copies <= MAX_COPIES)) throw new ApiError(400, `copies must be 1 to ${MAX_COPIES}`);
	if (!(chain === 0 || chain === 1) || !(precut === 0 || precut === 1)) throw new ApiError(400, 'chain and precut are 0 or 1');
	if (width > MAX_LINES) throw new ApiError(413, 'The label is longer than the device can take (about 1 m)');
	const expected = width * Math.ceil(height / 8);
	if (body.length !== expected) throw new ApiError(400, `the body is ${body.length} bytes, not ${expected}`);
	return {
		bitmap: unpackLines(body, width, height),
		copies,
		chain: chain === 1,
		precut: precut === 1,
		query: Object.fromEntries(query),
		body,
	};
}

/** Answer the printing requests; false for any other path */
export async function handleApi(backend: Backend, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
	const url = new URL(req.url ?? '/', 'http://device');
	const path = url.pathname;
	const method = req.method ?? 'GET';
	try {
		if (method === 'GET' && path === '/api/status') {
			json(res, 200, backend.status());
			return true;
		}
		if (method === 'POST' && path === '/api/printer/refresh') {
			await readBody(req);
			backend.refresh();
			json(res, 200, { ok: true });
			return true;
		}
		if (method === 'POST' && path === '/api/print') {
			const job = backend.print(parsePrintRequest(url.searchParams, await readBody(req)));
			json(res, 202, { ok: true, job });
			return true;
		}
	} catch (e) {
		if (e instanceof ApiError) json(res, e.status, { error: e.message });
		else json(res, 500, { error: (e as Error).message });
		return true;
	}
	return false;
}

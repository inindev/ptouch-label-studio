// P-Touch Label Studio for Linux: serves the label editor and prints its
// labels on a PT-P710BT or PT-D610BT on a USB cable. The page finds the
// device API (api/) here and prints through it, as it does on the pico2w
// device. See linux/README.md.
//
//   node server.mjs [--port 8080] [--host ADDRESS] [--device /dev/usb/lp0] [--page index.html]

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { version } from '../package.json';
import { handleApi, json } from '../api/router';
import { UsbBackend } from './usb-backend';

const USAGE = `Usage: node server.mjs [options]
  --port N         port to serve on (default 8080)
  --host ADDRESS   address to listen on (default: all)
  --device PATH    the printer's device node (default: the first PT-P710BT or
                   PT-D610BT found under /dev/usb)
  --page PATH      the label editor (default: index.html next to this folder)`;

const { values: args } = parseArgs({
	options: {
		port: { type: 'string', default: '8080' },
		host: { type: 'string' },
		device: { type: 'string' },
		page: { type: 'string' },
		help: { type: 'boolean', short: 'h' },
	},
});
if (args.help) {
	console.log(USAGE);
	process.exit(0);
}
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
	console.error(`Not a port: ${args.port}\n${USAGE}`);
	process.exit(2);
}

const log = (msg: string) => console.log(msg);

const pagePath = args.page ?? fileURLToPath(new URL('../index.html', import.meta.url));
let page: Buffer;
try {
	page = readFileSync(pagePath);
} catch (e) {
	console.error(`Cannot read the label editor: ${(e as Error).message}`);
	process.exit(1);
}
const pageGz = gzipSync(page, { level: 9 });

function servePage(req: IncomingMessage, res: ServerResponse) {
	const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
	const body = gz ? pageGz : page;
	res.setHeader('Content-Type', 'text/html; charset=utf-8');
	res.setHeader('Cache-Control', 'no-cache');
	res.setHeader('Vary', 'Accept-Encoding');
	if (gz) res.setHeader('Content-Encoding', 'gzip');
	res.setHeader('Content-Length', body.length);
	res.end(req.method === 'HEAD' ? undefined : body);
}

const backend = new UsbBackend(args.device, version, log);

async function handle(req: IncomingMessage, res: ServerResponse) {
	const path = new URL(req.url ?? '/', 'http://device').pathname;
	if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/' || path === '/index.html')) {
		servePage(req, res);
		return;
	}
	if (path.startsWith('/api/')) {
		if (await handleApi(backend, req, res)) {
			if (req.method !== 'GET') log(`${req.method} ${req.url} ${res.statusCode}`);
			return;
		}
		json(res, 404, { error: 'not found' });
		return;
	}
	res.statusCode = 404;
	res.setHeader('Content-Type', 'text/plain; charset=utf-8');
	res.end('Not found\n');
}

const server = createServer((req, res) => {
	handle(req, res).catch((e) => {
		log(`Internal error: ${(e as Error).stack ?? e}`);
		if (!res.headersSent) json(res, 500, { error: 'internal error' });
		else res.destroy();
	});
});

server.on('error', (e) => {
	console.error(`Cannot serve on port ${port}: ${e.message}`);
	process.exit(1);
});

server.listen(port, args.host, () => {
	log(`P-Touch Label Studio ${version}: serving on port ${port}${args.host ? ` of ${args.host}` : ''}`);
	backend.start();
});

let stopping = false;
async function stop(signal: string) {
	if (stopping) return;
	stopping = true;
	log(`${signal}: stopping after the printer operation under way`);
	server.close();
	server.closeIdleConnections();
	await Promise.race([backend.stop(), new Promise((r) => setTimeout(r, 60_000))]);
	process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));

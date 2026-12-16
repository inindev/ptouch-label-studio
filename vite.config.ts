import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { mockDevice } from './pico2w/mock/device-api.ts';

// `npm run build` inlines all scripts and styles into dist/index.html.
// `npm run dev:device` (mode "device") adds a mock of the device's web
// service, to work on the page's device mode without the board.
export default defineConfig(({ mode }) => ({
	base: './',
	plugins: [viteSingleFile(), ...(mode === 'device' ? [mockDevice()] : [])],
	build: { target: 'es2022' },
}));

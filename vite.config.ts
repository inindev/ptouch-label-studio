import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// `npm run build` inlines all scripts and styles into dist/index.html
export default defineConfig({
	base: './',
	plugins: [viteSingleFile()],
	build: { target: 'es2022' },
});

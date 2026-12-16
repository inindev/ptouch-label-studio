import { defineConfig } from 'vite';

// The Linux service as one file, dist/linux/server.mjs, with nothing to
// install but Node.js (20 or later): `npm run build:linux` builds the page,
// dist/index.html, first.
export default defineConfig({
	publicDir: false,
	build: {
		ssr: 'linux/main.ts',
		outDir: 'dist/linux',
		emptyOutDir: true,
		target: 'node20',
		minify: false,
		rolldownOptions: { output: { entryFileNames: 'server.mjs' } },
	},
	ssr: { target: 'node', noExternal: true },
});

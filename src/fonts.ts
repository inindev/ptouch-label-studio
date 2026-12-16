// The fonts the page offers: common families, kept if a canvas test shows
// they are installed, and the generic families.

export interface FontGroup {
	name: string;
	families: string[];
}

const COMMON = [
	// macOS
	'Helvetica',
	'Helvetica Neue',
	'Avenir',
	'Avenir Next',
	'Futura',
	'Gill Sans',
	'Optima',
	'Menlo',
	'Monaco',
	'SF Mono',
	'American Typewriter',
	'Didot',
	'Baskerville',
	'Palatino',
	'Rockwell',
	'Chalkboard SE',
	'Marker Felt',
	// Windows and Office
	'Arial',
	'Arial Narrow',
	'Arial Black',
	'Verdana',
	'Tahoma',
	'Trebuchet MS',
	'Segoe UI',
	'Calibri',
	'Cambria',
	'Consolas',
	'Courier New',
	'Georgia',
	'Times New Roman',
	'Impact',
	'Comic Sans MS',
	// Linux
	'DejaVu Sans',
	'DejaVu Sans Condensed',
	'DejaVu Sans Mono',
	'DejaVu Serif',
	'Liberation Sans',
	'Liberation Sans Narrow',
	'Liberation Mono',
	'Liberation Serif',
	'Ubuntu',
	'Ubuntu Condensed',
	'Ubuntu Mono',
	'Noto Sans',
	'Noto Serif',
	'Noto Sans Mono',
	'Cantarell',
	'Roboto',
	'Roboto Condensed',
	'Open Sans',
];

const GENERIC = ['sans-serif', 'serif', 'monospace'];

/** A family name as it must appear in a CSS font shorthand */
export function cssFamily(family: string): string {
	if (GENERIC.includes(family) || family === 'system-ui') return family;
	return `"${family.replace(/["\\]/g, '\\$&')}"`;
}

const probe = document.createElement('canvas').getContext('2d')!;

/** True if the family is installed: text set in it, with a generic fallback,
    measures differently from the fallback alone, for at least one fallback. */
export function isInstalled(family: string): boolean {
	const text = 'mmmmmmmmmmlli WQ@#0';
	return GENERIC.some((g) => {
		probe.font = `72px ${g}`;
		const base = probe.measureText(text).width;
		probe.font = `72px ${cssFamily(family)}, ${g}`;
		return probe.measureText(text).width !== base;
	});
}

let common: string[] | null = null;

export function groups(): FontGroup[] {
	common ??= COMMON.filter(isInstalled);
	return [
		{ name: 'Common', families: common },
		{ name: 'Generic', families: GENERIC },
	];
}

/** First common family that is installed, for new text */
export function defaultFamily(): string {
	return ['Helvetica', 'Arial', 'DejaVu Sans', 'Liberation Sans'].find(isInstalled) ?? 'sans-serif';
}

// Line icons, 24×24, drawn with the current text color.

const svg = (body: string) =>
	`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
	text: svg('<path d="M5 7V5h14v2M12 5v14M9 19h6"/>'),
	image: svg('<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>'),
	usb: svg('<path d="M12 3v13M12 3l-2.5 3M12 3l2.5 3M8 10v2.5l4 3M16 9v3l-4 3"/><circle cx="12" cy="18.5" r="2"/>'),
	bluetooth: svg('<path d="m7 7 10 10-5 5V2l5 5L7 17"/>'),
	refresh: svg('<path d="M20 12a8 8 0 1 1-2.4-5.7L20 8.5M20 4v4.5h-4.5"/>'),
	minus: svg('<path d="M6 12h12"/>'),
	plus: svg('<path d="M12 6v12M6 12h12"/>'),
	printer: svg('<path d="M7 9V3h10v6M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><rect x="7" y="14" width="10" height="7" rx="1"/>'),
	download: svg('<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14"/>'),
	undo: svg('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
	redo: svg('<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
	trash: svg('<path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13"/>'),
	fitY: svg('<path d="M12 4v16M8.5 7.5 12 4l3.5 3.5M8.5 16.5 12 20l3.5-3.5M5 4h14M5 20h14"/>'),
	unplug: svg('<path d="m4 20 4-4M15 4l-3 3M20 9l-3 3M9.5 9.5l5 5M7 12l5 5 2.5-2.5a3.5 3.5 0 0 0 0-5l0 0a3.5 3.5 0 0 0-5 0Z"/>'),
	logo: `<svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect x="2" y="9" width="28" height="14" rx="3" fill="var(--accent)"/><rect x="6" y="13" width="9" height="2.4" rx="1.2" fill="#fff"/><rect x="6" y="16.6" width="14" height="2.4" rx="1.2" fill="#fff" opacity=".75"/><path d="M24 9v14" stroke="#fff" stroke-width="1.4" stroke-dasharray="2 2"/></svg>`,
};

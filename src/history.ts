// Undo and redo for the design: a snapshot of the items after each change.

import type { Item, Label } from './editor';

interface Snapshot {
	items: Item[];
	key: string; // what the snapshot is compared by
}

const clone = (items: Item[]) => items.map((it) => ({ ...it }));

/** Everything that makes a change, except the size of text that follows a
    size preset: that size is worked out again from the rest */
const keyOf = (items: Item[]) =>
	JSON.stringify(items.map((it) => (it.kind === 'text' && it.fit ? { ...it, size: 0 } : it)));

export class History {
	private past: Snapshot[] = [];
	private future: Snapshot[] = [];
	private present: Snapshot;
	private lastMerge: string | undefined;
	private lastTime = 0;
	private static readonly LIMIT = 200;
	private static readonly MERGE_MS = 1000;

	constructor(private label: Label) {
		this.present = this.take();
	}

	get canUndo() {
		return this.past.length > 0;
	}
	get canRedo() {
		return this.future.length > 0;
	}

	/** Forget all steps; the design as it is becomes the starting point */
	reset() {
		this.past = [];
		this.future = [];
		this.present = this.take();
	}

	/** Record the design as a step, if it changed. Changes with the same merge
	    key that follow each other quickly (typing, nudging) make one step. */
	commit(merge?: string) {
		const now = this.take();
		if (now.key === this.present.key) return;
		const t = performance.now();
		if (!merge || merge !== this.lastMerge || t - this.lastTime > History.MERGE_MS) {
			this.past.push(this.present);
			if (this.past.length > History.LIMIT) this.past.shift();
		}
		this.present = now;
		this.future = [];
		this.lastMerge = merge;
		this.lastTime = t;
	}

	undo(): boolean {
		const s = this.past.pop();
		if (!s) return false;
		this.future.push(this.present);
		this.restore(s);
		return true;
	}

	redo(): boolean {
		const s = this.future.pop();
		if (!s) return false;
		this.past.push(this.present);
		this.restore(s);
		return true;
	}

	private take(): Snapshot {
		return { items: clone(this.label.items), key: keyOf(this.label.items) };
	}

	private restore(s: Snapshot) {
		this.present = s;
		this.label.items = clone(s.items);
		this.lastMerge = undefined;
	}
}

/**
 * Drives the ctx.ui.custom() dialogs that question tools open: the real
 * component, raw terminal key sequences, and plain-text screens, so tests see
 * what the learner sees.
 */

import { visibleWidth } from "@earendil-works/pi-tui";

export const keys = {
	enter: "\r",
	tab: "\t",
	shiftTab: "\x1b[Z",
	escape: "\x1b",
	space: " ",
	up: "\x1b[A",
	down: "\x1b[B",
} as const;

interface DialogComponent {
	render(width: number): readonly string[];
	handleInput?(data: string): void;
	dispose?(): void;
}

type DialogFactory = (
	tui: unknown,
	theme: unknown,
	keybindings: unknown,
	done: (value: unknown) => void,
) => DialogComponent | Promise<DialogComponent>;

const ANSI = /\x1b\[[0-9;]*m/g;

export const plainTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

export interface DialogHarness {
	/** The `ctx` to hand a tool's execute(). */
	ctx: unknown;
	/** How many dialogs have been opened so far. */
	opened(): number;
	isOpen(): boolean;
	press(...inputs: string[]): void;
	/** Typed text, one key per character, as a terminal delivers it. */
	type(text: string): void;
	/** The open dialog as plain text; fails if any line is wider than the terminal, as pi does. */
	screen(width?: number): string;
	/** Title of the open ctx.ui.editor() dialog, if one is open. */
	editorTitle(): string | undefined;
	/** Submits (or, with undefined, cancels) the open ctx.ui.editor() dialog. */
	submitEditor(value: string | undefined): void;
}

const harnesses = new Set<DialogHarness>();

/**
 * Closes any dialog a test left open. Question tools share one UI lock, so
 * an abandoned dialog would block every later test's dialog.
 */
export async function closeOpenDialogs(): Promise<void> {
	for (const harness of harnesses) {
		if (harness.editorTitle() !== undefined) harness.submitEditor(undefined);
		for (let attempt = 0; attempt < 5 && harness.isOpen(); attempt++) harness.press(keys.escape);
	}
	harnesses.clear();
	await settle();
}

export function createDialogHarness(): DialogHarness {
	let open: DialogComponent | undefined;
	let editor: { title: string; resolve(value: string | undefined): void } | undefined;
	let openedCount = 0;
	const tui = { requestRender() {}, terminal: { rows: 40, columns: 100 } };

	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			custom(factory: DialogFactory) {
				return new Promise((resolve) => {
					let closed = false;
					let component: DialogComponent | undefined;
					// Mirrors pi: resolve first, then dispose the component.
					const done = (value: unknown) => {
						if (closed) return;
						closed = true;
						if (open === component) open = undefined;
						resolve(value);
						component?.dispose?.();
					};
					void Promise.resolve(factory(tui, plainTheme, {}, done)).then((c) => {
						if (closed) return;
						component = c;
						open = c;
						openedCount++;
					});
				});
			},
			editor(title: string) {
				openedCount++;
				return new Promise<string | undefined>((resolve) => {
					editor = { title, resolve };
				});
			},
		},
	};

	function current(): DialogComponent {
		if (!open) throw new Error("no dialog is open");
		return open;
	}

	const harness: DialogHarness = {
		ctx,
		opened: () => openedCount,
		isOpen: () => open !== undefined,
		editorTitle: () => editor?.title,
		submitEditor(value) {
			if (!editor) throw new Error("no editor dialog is open");
			const { resolve } = editor;
			editor = undefined;
			resolve(value);
		},
		press(...inputs) {
			for (const input of inputs) current().handleInput?.(input);
		},
		type(text) {
			for (const ch of text) current().handleInput?.(ch);
		},
		screen(width = 80) {
			const lines = current().render(width);
			for (const [i, line] of lines.entries()) {
				if (visibleWidth(line) > width) {
					throw new Error(`line ${i} is ${visibleWidth(line)} wide, terminal is ${width}: ${line}`);
				}
			}
			return lines.map((l) => l.replace(ANSI, "")).join("\n");
		},
	};
	harnesses.add(harness);
	return harness;
}

/** Lets a dialog that waits on the shared UI lock or an async factory open. */
export function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** The digit key that picks the displayed option containing `text` (options may be shuffled). */
export function digitFor(screen: string, text: string): string {
	const line = screen.split("\n").find((l) => l.includes(text));
	const digit = line?.match(/(\d)\. /)?.[1];
	if (!digit) throw new Error(`option "${text}" is not on screen:\n${screen}`);
	return digit;
}

/**
 * Question dialogs that honour the tool call's AbortSignal.
 *
 * pi's abort fires the signal and then waits for every running tool to
 * finish, and it aborts before switching sessions or quitting. A tool still
 * waiting on an open dialog would stall all of those until the learner
 * answered, so an aborted call rejects with the signal's reason instead.
 */

import type { ExtensionUIContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

type DialogFactory<T> = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T) => void,
) => Component & { dispose?(): void };

const ABORTED = Symbol("aborted");

/** ctx.ui.custom() whose dialog closes when the tool call is aborted. */
export async function customUntilAborted<T>(
	ui: Pick<ExtensionUIContext, "custom">,
	signal: AbortSignal | undefined,
	factory: DialogFactory<T>,
): Promise<T> {
	signal?.throwIfAborted();
	const result = await ui.custom<T | typeof ABORTED>((tui, theme, keybindings, done) => {
		const onAbort = () => done(ABORTED);
		signal?.addEventListener("abort", onAbort, { once: true });
		return factory(tui, theme, keybindings, (value) => {
			signal?.removeEventListener("abort", onAbort);
			done(value);
		});
	});
	if (result === ABORTED) signal?.throwIfAborted();
	return result as T;
}

/**
 * Stops waiting on a dialog pi owns, such as ctx.ui.editor(), which has no
 * way to be closed from here; pi removes it when it resets extension UI
 * after the abort (session switch, quit).
 */
export async function untilAborted<T>(open: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return open();
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		open().then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

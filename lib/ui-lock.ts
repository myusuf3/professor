/**
 * Shared UI mutex for question dialogs (quiz, ask_user_question). pi stacks
 * concurrent dialogs and shows the newest, so question tools called in
 * parallel would reach the learner in reverse order; serializing across all
 * of them shows one dialog at a time, in call order. Stashed on globalThis so
 * it stays a single lock even if this module is instantiated more than once.
 */

interface UiLock {
	withLock<T>(fn: () => T | Promise<T>): Promise<T>;
}

const KEY = "__professorUiLock";

function getLock(): UiLock {
	const g = globalThis as Record<string, unknown>;
	if (!g[KEY]) {
		let chain: Promise<void> = Promise.resolve();
		g[KEY] = {
			withLock<T>(fn: () => T | Promise<T>): Promise<T> {
				const prev = chain;
				let release!: () => void;
				chain = new Promise<void>((r) => {
					release = r;
				});
				return prev.then(fn).finally(() => release());
			},
		} satisfies UiLock;
	}
	return g[KEY] as UiLock;
}

export function withUiLock<T>(fn: () => T | Promise<T>): Promise<T> {
	return getLock().withLock(fn);
}

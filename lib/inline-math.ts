/**
 * Inline math in plain text (quiz prompts, options, explanations), rendered
 * the way pi's Markdown renders it in the conversation: pi-tui's renderLatex
 * does the conversion, and the delimiter rules below mirror pi's tokenizer so
 * that prices ($5 and $10) and shell variables ($HOME) stay literal.
 */

import { renderLatex } from "@earendil-works/pi-tui";

const DELIMITERS = [
	["$$", "$$"],
	["\\(", "\\)"],
	["\\[", "\\]"],
	["$", "$"],
] as const;

function isEscaped(text: string, index: number): boolean {
	let backslashes = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
	return backslashes % 2 === 1;
}

function findUnescaped(text: string, needle: string, from: number): number {
	let index = text.indexOf(needle, from);
	while (index >= 0 && isEscaped(text, index)) index = text.indexOf(needle, index + needle.length);
	return index;
}

/** pi's tests for a $…$ pair that is really currency, a shell variable, or code. */
function isPlainDollars(tex: string, after: string): boolean {
	return (
		/\s$/.test(tex) ||
		/^\d/.test(after) ||
		(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(tex) && /^[A-Za-z_][A-Za-z0-9_]*/.test(after)) ||
		tex.includes("`")
	);
}

function mathAt(text: string, start: number): { tex: string; end: number } | undefined {
	const pair = DELIMITERS.find(([open]) => text.startsWith(open, start));
	if (!pair) return undefined;
	const [open, close] = pair;
	if (open === "$" && !/\S/.test(text[start + 1] ?? "")) return undefined;
	const closeAt = findUnescaped(text, close, start + open.length);
	if (closeAt < 0) return undefined;
	const tex = text.slice(start + open.length, closeAt);
	if (!tex || tex.includes("\n")) return undefined;
	if (open === "$" && isPlainDollars(tex, text.slice(closeAt + 1))) return undefined;
	return { tex, end: closeAt + close.length };
}

export function renderInlineMath(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const math = mathAt(text, i);
		if (math) {
			const rendered = renderLatex(math.tex);
			out += rendered !== undefined && !rendered.includes("\n") ? rendered : text.slice(i, math.end);
			i = math.end;
		} else if (text.startsWith("\\$", i)) {
			out += "$";
			i += 2;
		} else {
			out += text[i];
			i++;
		}
	}
	return out;
}

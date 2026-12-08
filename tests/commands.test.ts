import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import lessonState from "../extensions/lesson-state.ts";
import mdlog from "../extensions/mdlog.ts";
import { createMockPi } from "./helpers.ts";

// pi matches its own commands against the exact input before expanding prompt
// templates, so a professor command sharing a built-in's name only works with
// arguments. pi does not export the list, so read it from the installed package.
async function builtinCommandNames(): Promise<string[]> {
	const file = new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js",
		import.meta.url,
	);
	const { BUILTIN_SLASH_COMMANDS } = (await import(file.href)) as {
		BUILTIN_SLASH_COMMANDS: readonly { name: string }[];
	};
	return BUILTIN_SLASH_COMMANDS.map((c) => c.name);
}

function professorCommandNames(): string[] {
	const templates = fs
		.readdirSync(fileURLToPath(new URL("../prompts", import.meta.url)))
		.filter((f) => f.endsWith(".md"))
		.map((f) => f.slice(0, -".md".length));
	const mock = createMockPi();
	lessonState(mock.pi as never);
	mdlog(mock.pi as never);
	return [...templates, ...mock.commands.keys()];
}

describe("professor's slash commands", () => {
	it("never share a name with a pi built-in command", async () => {
		const builtins = new Set(await builtinCommandNames());
		expect(builtins.size).toBeGreaterThan(0);

		expect(professorCommandNames().filter((name) => builtins.has(name))).toEqual([]);
	});
});

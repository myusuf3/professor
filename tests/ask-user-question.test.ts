import { afterEach, describe, expect, it } from "vitest";
import askUserQuestion from "../extensions/ask-user-question.ts";
import { closeOpenDialogs, createDialogHarness, keys, plainTheme, settle } from "./dialog-harness.ts";
import { createMockPi } from "./helpers.ts";

afterEach(closeOpenDialogs);

function askTool() {
	const mock = createMockPi();
	askUserQuestion(mock.pi as never);
	return mock.tools.get("ask_user_question")!;
}

async function ask(params: Record<string, unknown>, signal?: AbortSignal) {
	const ui = createDialogHarness();
	const result = askTool().execute("call", params, signal, undefined, ui.ctx as never);
	// Tests assert on the result later; observe it now so a call that fails
	// before its dialog opens is not reported as an unhandled rejection.
	result.catch(() => {});
	await settle();
	return { ui, result };
}

async function text(result: Promise<{ content: { type: "text"; text: string }[] }>): Promise<string> {
	return (await result).content[0].text;
}

const goalOptions = [{ label: "Read the code (Recommended)", value: "repo" }, { label: "Understand the concept" }, { label: "Both" }];

describe("ask_user_question — single-select", () => {
	it("returns the option picked by its digit", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		expect(ui.screen()).toContain("What is your goal?");
		ui.press("2");
		expect(await text(result)).toBe("User selected: 2. Understand the concept");
	});

	it("returns the focused option on Enter", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.down, keys.down, keys.enter);
		expect(await text(result)).toBe("User selected: 3. Both");
	});

	it("accepts a custom answer through Other", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.down, keys.down, keys.down, keys.enter);
		ui.type("build my own");
		ui.press(keys.enter);
		expect(await text(result)).toBe("User selected: Other: build my own");
	});

	it("cancels on Escape", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.escape);
		expect(await text(result)).toBe("User cancelled the question");
	});
});

describe("ask_user_question — multi-select", () => {
	it("returns every toggled option once Submit is chosen", async () => {
		const { ui, result } = await ask({ question: "Which topics?", options: goalOptions, multiSelect: true });
		ui.press("1", "3");
		for (let i = 0; i < 4; i++) ui.press(keys.down);
		ui.press(keys.enter);
		expect(await text(result)).toBe("User selected:\n- 1. Read the code (Recommended)\n- 3. Both");
	});

	it("keeps Submit locked until something is selected", async () => {
		const { ui } = await ask({ question: "Which topics?", options: goalOptions, multiSelect: true });
		for (let i = 0; i < 4; i++) ui.press(keys.down);
		ui.press(keys.enter);
		expect(ui.screen()).toContain("Select at least one answer before submitting.");
	});
});

describe("ask_user_question — aborted tool calls", () => {
	it("closes an option dialog and fails the call when the turn is aborted", async () => {
		const abort = new AbortController();
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions }, abort.signal);
		expect(ui.isOpen()).toBe(true);

		abort.abort();
		await expect(result).rejects.toThrow(/abort/i);
		expect(ui.isOpen()).toBe(false);
	});

	it("stops waiting on the free-text editor when the turn is aborted", async () => {
		const abort = new AbortController();
		const { result } = await ask({ question: "What do you already know?" }, abort.signal);
		abort.abort();
		await expect(result).rejects.toThrow(/abort/i);
	});

	it("fails a call that was aborted before it asked anything", async () => {
		const abort = new AbortController();
		abort.abort();
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions }, abort.signal);
		await expect(result).rejects.toThrow(/abort/i);
		expect(ui.opened()).toBe(0);
	});

	it("still asks the follow-up question after an aborted one", async () => {
		const abort = new AbortController();
		const first = await ask({ question: "First?", options: goalOptions }, abort.signal);
		abort.abort();
		await expect(first.result).rejects.toThrow(/abort/i);

		const next = await ask({ question: "Follow-up?", options: goalOptions });
		expect(next.ui.screen()).toContain("Follow-up?");
	});
});

describe("ask_user_question — free text", () => {
	it("asks in an editor titled with the question and its details", async () => {
		const { ui, result } = await ask({ question: "What do you already know?", details: "A sentence is fine." });
		expect(ui.editorTitle()).toBe("What do you already know?\n\nA sentence is fine.");
		ui.submitEditor("  modular arithmetic  ");
		expect(await text(result)).toBe("User answered: modular arithmetic");
	});

	it("reports a closed editor as cancelled", async () => {
		const { ui, result } = await ask({ question: "What do you already know?" });
		ui.submitEditor(undefined);
		expect(await text(result)).toBe("User cancelled the question");
	});
});

describe("ask_user_question — rendering a call while its arguments stream in", () => {
	function renderCall(args: Record<string, unknown>): string {
		const component = askTool().renderCall!(args, plainTheme, {}) as { render(width: number): readonly string[] };
		return component.render(120).join("\n");
	}

	it("shows the question before any option has a label", () => {
		const rendered = renderCall({ question: "What is your goal?", options: [{ label: "Read the code" }, {}] });
		expect(rendered).toContain("ask What is your goal?");
		expect(rendered).toContain("Options: Read the code, Other");
	});

	it("renders before the question itself has arrived", () => {
		expect(renderCall({})).toContain("ask");
	});
});

describe("ask_user_question — outside lessons", () => {
	it("describes itself without assuming a lesson, since every pi session loads it", () => {
		const tool = askTool() as unknown as { description: string; promptSnippet?: string; promptGuidelines?: string[] };
		const modelFacing = [tool.description, tool.promptSnippet ?? "", ...(tool.promptGuidelines ?? [])].join("\n");

		expect(modelFacing).not.toMatch(/learner|lesson/i);
	});
});

describe("ask_user_question — in pi's RPC mode, where only plain dialogs exist", () => {
	function rpc(replies: { select?: (title: string, options: string[]) => string | undefined; input?: string }) {
		const asked: { select: { title: string; options: string[] }[]; input: string[] } = { select: [], input: [] };
		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				custom: async () => undefined,
				select: async (title: string, options: string[]) => {
					asked.select.push({ title, options });
					return replies.select?.(title, options);
				},
				input: async (title: string) => {
					asked.input.push(title);
					return replies.input;
				},
				editor: async () => undefined,
			},
		};
		return { ctx, asked };
	}

	async function askIn(ctx: unknown, params: Record<string, unknown>) {
		return askTool().execute("call", params, undefined, undefined, ctx as never);
	}

	it("asks a single-select question as a plain select", async () => {
		const { ctx, asked } = rpc({ select: (_title, options) => options[1] });

		const result = await askIn(ctx, { question: "What is your goal?", options: goalOptions });

		expect(result.content[0].text).toBe("User selected: 2. Understand the concept");
		expect(asked.select[0]).toEqual({
			title: "What is your goal?",
			options: ["Read the code (Recommended)", "Understand the concept", "Both", "Other"],
		});
	});

	it("takes a custom answer through Other", async () => {
		const { ctx } = rpc({ select: () => "Other", input: "build my own" });

		const result = await askIn(ctx, { question: "What is your goal?", options: goalOptions });

		expect(result.content[0].text).toBe("User selected: Other: build my own");
	});

	it("reports a dismissed select as cancelled", async () => {
		const { ctx } = rpc({ select: () => undefined });

		const result = await askIn(ctx, { question: "What is your goal?", options: goalOptions });

		expect(result.content[0].text).toBe("User cancelled the question");
	});

	it("rejects an aborted call, as the terminal dialogs do", async () => {
		const { ctx } = rpc({ select: () => undefined });
		const controller = new AbortController();
		controller.abort();

		await expect(
			askTool().execute("call", { question: "What is your goal?", options: goalOptions }, controller.signal, undefined, ctx as never),
		).rejects.toThrow(/abort/i);
	});

	it("says multi-select is unavailable instead of claiming the user cancelled", async () => {
		const { ctx, asked } = rpc({});

		const result = await askIn(ctx, { question: "Which apply?", options: goalOptions, multiSelect: true });

		expect(result.details).toMatchObject({ status: "unavailable" });
		expect(result.content[0].text).not.toMatch(/cancelled/i);
		expect(asked.select).toEqual([]);
	});
});

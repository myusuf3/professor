import { afterEach, describe, expect, it } from "vitest";
import askUserQuestion from "../extensions/ask-user-question.ts";
import { closeOpenDialogs, createDialogHarness, keys, settle } from "./dialog-harness.ts";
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
		expect(await text(result)).toBe("Learner selected: 2. Understand the concept");
	});

	it("returns the focused option on Enter", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.down, keys.down, keys.enter);
		expect(await text(result)).toBe("Learner selected: 3. Both");
	});

	it("accepts a custom answer through Other", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.down, keys.down, keys.down, keys.enter);
		ui.type("build my own");
		ui.press(keys.enter);
		expect(await text(result)).toBe("Learner selected: Other: build my own");
	});

	it("cancels on Escape", async () => {
		const { ui, result } = await ask({ question: "What is your goal?", options: goalOptions });
		ui.press(keys.escape);
		expect(await text(result)).toBe("Learner cancelled the question");
	});
});

describe("ask_user_question — multi-select", () => {
	it("returns every toggled option once Submit is chosen", async () => {
		const { ui, result } = await ask({ question: "Which topics?", options: goalOptions, multiSelect: true });
		ui.press("1", "3");
		for (let i = 0; i < 4; i++) ui.press(keys.down);
		ui.press(keys.enter);
		expect(await text(result)).toBe("Learner selected:\n- 1. Read the code (Recommended)\n- 3. Both");
	});

	it("keeps Submit locked until something is selected", async () => {
		const { ui } = await ask({ question: "Which topics?", options: goalOptions, multiSelect: true });
		for (let i = 0; i < 4; i++) ui.press(keys.down);
		ui.press(keys.enter);
		expect(ui.screen()).toContain("Select at least one answer before submitting.");
	});
});

describe("ask_user_question — free text", () => {
	it("asks in an editor titled with the question and its details", async () => {
		const { ui, result } = await ask({ question: "What do you already know?", details: "A sentence is fine." });
		expect(ui.editorTitle()).toBe("What do you already know?\n\nA sentence is fine.");
		ui.submitEditor("  modular arithmetic  ");
		expect(await text(result)).toBe("Learner answered: modular arithmetic");
	});

	it("reports a closed editor as cancelled", async () => {
		const { ui, result } = await ask({ question: "What do you already know?" });
		ui.submitEditor(undefined);
		expect(await text(result)).toBe("Learner cancelled the question");
	});
});

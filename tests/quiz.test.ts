import { afterEach, describe, expect, it } from "vitest";
import quiz from "../extensions/quiz.ts";
import { closeOpenDialogs, createDialogHarness, digitFor, keys, settle } from "./dialog-harness.ts";
import { createMockPi } from "./helpers.ts";

afterEach(closeOpenDialogs);

interface QuestionParams {
	id: string;
	label?: string;
	prompt: string;
	options: string[];
	correctAnswer: string | string[];
	explanation: string;
	multiSelect?: boolean;
	shuffle?: boolean;
}

function question(overrides: Partial<QuestionParams> & Pick<QuestionParams, "id">): QuestionParams {
	return {
		prompt: `Prompt for ${overrides.id}`,
		options: ["alpha", "beta", "gamma", "delta"],
		correctAnswer: "alpha",
		explanation: `Explanation for ${overrides.id}`,
		shuffle: false,
		...overrides,
	};
}

function quizTool() {
	const mock = createMockPi();
	quiz(mock.pi as never);
	return mock.tools.get("quiz")!;
}

/** Opens the quiz and returns the harness plus the pending tool result. */
async function start(questions: QuestionParams[], signal?: AbortSignal) {
	const ui = createDialogHarness();
	const result = quizTool().execute("call", { questions }, signal, undefined, ui.ctx as never);
	await settle();
	return { ui, result };
}

function text(result: { content: { type: "text"; text: string }[] }): string {
	return result.content[0].text;
}

describe("quiz — single question", () => {
	it("grades a correct pick, shows the results screen, then reports to the model", async () => {
		const { ui, result } = await start([question({ id: "n1" })]);

		ui.press(digitFor(ui.screen(), "alpha"));
		expect(ui.screen()).toContain("Results — 1/1");
		expect(ui.screen()).toContain("Explanation for n1");

		ui.press(keys.enter);
		const out = text(await result);
		expect(out).toContain('Q1 (n1): CORRECT — selected 1. "alpha"');
		expect(out).toContain("Score: 1/1");
	});

	it("reports a wrong pick with the correct answer", async () => {
		const { ui, result } = await start([question({ id: "n1" })]);
		ui.press(digitFor(ui.screen(), "gamma"), keys.enter);
		expect(text(await result)).toContain('Q1 (n1): WRONG — selected 3. "gamma", correct was 1. "alpha"');
	});

	it("records I don't know as its own signal", async () => {
		const { ui, result } = await start([question({ id: "n1" })]);
		ui.press(digitFor(ui.screen(), "I don't know"), keys.enter);
		expect(text(await result)).toContain('Q1 (n1): I DON\'T KNOW — correct was 1. "alpha"');
	});

	it("grades by value even when options are shuffled", async () => {
		for (let run = 0; run < 10; run++) {
			const { ui, result } = await start([question({ id: "n1", shuffle: true })]);
			ui.press(digitFor(ui.screen(), "alpha"), keys.enter);
			expect(text(await result)).toContain("CORRECT");
		}
	});

	it("cancels on Escape", async () => {
		const { ui, result } = await start([question({ id: "n1" })]);
		ui.press(keys.escape);
		expect(text(await result)).toBe("Learner cancelled the quiz");
	});
});

describe("quiz — multiSelect", () => {
	const multi = question({
		id: "m1",
		multiSelect: true,
		correctAnswer: ["alpha", "gamma"],
	});

	it("grades the exact set as correct", async () => {
		const { ui, result } = await start([multi]);
		ui.press(digitFor(ui.screen(), "alpha"), digitFor(ui.screen(), "gamma"), keys.enter);
		expect(ui.screen()).toContain("Results — 1/1");
		ui.press(keys.enter);
		expect(text(await result)).toContain("CORRECT");
	});

	it("gives no partial credit for a subset", async () => {
		const { ui, result } = await start([multi]);
		ui.press(digitFor(ui.screen(), "alpha"), keys.enter, keys.enter);
		expect(text(await result)).toContain("WRONG");
	});
});

describe("quiz — several questions", () => {
	it("advances to the next question after each answer, then submits", async () => {
		const { ui, result } = await start([
			question({ id: "n1", prompt: "First prompt" }),
			question({ id: "n2", prompt: "Second prompt", correctAnswer: "beta" }),
		]);

		expect(ui.screen()).toContain("First prompt");
		ui.press(digitFor(ui.screen(), "alpha"));
		expect(ui.screen()).toContain("Second prompt");
		ui.press(digitFor(ui.screen(), "beta"));
		expect(ui.screen()).toContain("Ready to submit");

		ui.press(keys.enter);
		expect(ui.screen()).toContain("Results — 2/2");
		ui.press(keys.enter);

		const out = text(await result);
		expect(out).toContain("Q1 (n1): CORRECT");
		expect(out).toContain("Q2 (n2): CORRECT");
		expect(out).toContain("Score: 2/2");
	});

	it("keeps Submit locked until every question is answered", async () => {
		const { ui, result } = await start([question({ id: "n1" }), question({ id: "n2" })]);
		ui.press(digitFor(ui.screen(), "alpha"), keys.tab);
		expect(ui.screen()).toContain("Unanswered: Q2");
		ui.press(keys.enter);
		expect(ui.screen()).toContain("Ready to submit");

		ui.press(keys.escape);
		expect(text(await result)).toBe("Learner cancelled the quiz");
	});
});

describe("quiz — validation", () => {
	it("rejects a correctAnswer that is not one of the options", async () => {
		const ui = createDialogHarness();
		await expect(
			quizTool().execute("call", { questions: [question({ id: "n1", correctAnswer: "omega" })] }, undefined, undefined, ui.ctx as never),
		).rejects.toThrow(/does not match any option/);
	});
});

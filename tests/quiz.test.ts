import { afterEach, describe, expect, it } from "vitest";
import quiz from "../extensions/quiz.ts";
import { closeOpenDialogs, createDialogHarness, digitFor, keys, plainTheme, settle } from "./dialog-harness.ts";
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
	// Tests assert on the result later; observe it now so a call that fails
	// before its dialog opens is not reported as an unhandled rejection.
	result.catch(() => {});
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

describe("quiz — questions sharing an id (several questions on one lesson node)", () => {
	const sharedNode = () => [
		question({ id: "oprf", prompt: "Which attack does the blind stop?", explanation: "Why the blind exists" }),
		question({
			id: "oprf",
			prompt: "Why multiply by the inverse blind?",
			options: ["rerandomise", "hide output", "bind transcript", "cancel the blind"],
			correctAnswer: "cancel the blind",
			explanation: "Why unblinding works",
		}),
	];

	it("asks the second question instead of treating it as already answered", async () => {
		const { ui } = await start(sharedNode());
		ui.press(digitFor(ui.screen(), "beta"));

		const screen = ui.screen();
		expect(screen).toContain("Why multiply by the inverse blind?");
		expect(screen).not.toContain("●");
		expect(screen).toContain("■ Q1");
		expect(screen).toContain("□ Q2");
	});

	it("grades and reports each question against its own answer", async () => {
		const { ui, result } = await start(sharedNode());
		ui.press(digitFor(ui.screen(), "beta"));
		ui.press(digitFor(ui.screen(), "cancel the blind"));
		ui.press(keys.enter);

		const results = ui.screen();
		expect(results).toContain("Results — 1/2");
		expect(results).toContain("Why the blind exists");
		expect(results).toContain("Why unblinding works");

		ui.press(keys.enter);
		const out = text(await result);
		expect(out).toContain('Q1 (oprf): WRONG — selected 2. "beta", correct was 1. "alpha"');
		expect(out).toContain('Q2 (oprf): CORRECT — selected 4. "cancel the blind"');
		expect(out).toContain("Score: 1/2");
	});

	it("keeps a reasoning note on the question it was written for", async () => {
		const { ui, result } = await start(sharedNode());
		ui.press("n");
		ui.type("guessing");
		ui.press(keys.enter);
		ui.press(digitFor(ui.screen(), "alpha"));
		expect(ui.screen()).not.toContain("guessing");
		ui.press(digitFor(ui.screen(), "cancel the blind"), keys.enter, keys.enter);

		const out = text(await result);
		expect(out.match(/learner's reasoning: guessing/g)).toHaveLength(1);
		expect(out).toMatch(/Q1 \(oprf\): CORRECT[^\n]*\n {2}learner's reasoning: guessing/);
	});

	it("renders each answer against its own question in the transcript", async () => {
		const { ui, result } = await start(sharedNode());
		ui.press(digitFor(ui.screen(), "beta"));
		ui.press(digitFor(ui.screen(), "cancel the blind"), keys.enter, keys.enter);

		const rendered = renderTranscript(await result);
		expect(rendered).toContain("✗ Q1: 2. beta");
		expect(rendered).toContain("✓ Q2: 4. cancel the blind");
	});
});

describe("quiz — transcript rendering of stored results", () => {
	it("still resolves answers by id for results stored before answers recorded their question", () => {
		const stored = {
			content: [{ type: "text" as const, text: "stored" }],
			details: {
				questions: [
					{ id: "n1", label: "Q1", prompt: "p1", options: ["a", "b"], correctIndices: [1], multi: false },
					{ id: "n2", label: "Q2", prompt: "p2", options: ["c", "d"], correctIndices: [2], multi: false },
				],
				answers: [
					{ id: "n2", selectedIndices: [2], correct: true, idk: false },
					{ id: "n1", selectedIndices: [2], correct: false, idk: false },
				],
				cancelled: false,
			},
		};
		const rendered = renderTranscript(stored);
		expect(rendered).toContain("✓ Q2: 2. d");
		expect(rendered).toContain("✗ Q1: 2. b");
	});
});

function renderTranscript(result: unknown): string {
	const component = quizTool().renderResult!(result, { expanded: false, isPartial: false }, plainTheme, {}) as {
		render(width: number): readonly string[];
	};
	return component.render(120).join("\n");
}

describe("quiz — aborted tool calls", () => {
	it("closes the dialog and fails the call when the turn is aborted", async () => {
		const abort = new AbortController();
		const { ui, result } = await start([question({ id: "n1" })], abort.signal);
		expect(ui.isOpen()).toBe(true);

		abort.abort();
		await expect(result).rejects.toThrow(/abort/i);
		expect(ui.isOpen()).toBe(false);
	});

	it("still opens the follow-up quiz after an aborted one", async () => {
		const abort = new AbortController();
		const first = await start([question({ id: "n1" })], abort.signal);
		abort.abort();
		await expect(first.result).rejects.toThrow(/abort/i);

		const next = await start([question({ id: "n2", prompt: "Follow-up prompt" })]);
		expect(next.ui.screen()).toContain("Follow-up prompt");
	});

	it("never opens a quiz that was aborted while waiting for another dialog", async () => {
		const open = await start([question({ id: "n1" })]);
		const abort = new AbortController();
		const queued = await start([question({ id: "n2" })], abort.signal);
		expect(queued.ui.opened()).toBe(0);

		abort.abort();
		open.ui.press(keys.escape);
		await expect(queued.result).rejects.toThrow(/abort/i);
		expect(queued.ui.opened()).toBe(0);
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

describe("quiz — rendering a call while its arguments stream in", () => {
	function renderCall(args: Record<string, unknown>): string {
		const component = quizTool().renderCall!(args, plainTheme, {}) as { render(width: number): readonly string[] };
		return component.render(120).join("\n");
	}

	it("counts questions whose fields have not arrived yet", () => {
		expect(renderCall({ questions: [{ id: "n1", label: "Curl" }, {}] })).toContain("quiz 2 questions (Curl, Q2)");
	});

	it("renders before any question has arrived", () => {
		expect(renderCall({})).toContain("quiz 0 questions");
	});
});

describe("quiz — math in questions", () => {
	it("renders LaTeX the way pi renders it in the conversation", async () => {
		const { ui } = await start([
			question({
				id: "m",
				prompt: "Is $\\texttt{verify}(p, R) \\in \\{\\text{yes}, \\text{no}\\}$ total?",
				options: ["$x^2$", "$\\{x \\mid x > 0\\}$", "$\\mathbf{v}$", "none"],
				correctAnswer: "$x^2$",
			}),
		]);

		const screen = ui.screen(100);
		expect(screen).toContain("Is verify(p, R) ∈ {yes, no} total?");
		expect(screen).toContain("x²");
		expect(screen).toContain("{x ∣ x > 0}");
		expect(screen).not.toContain("\\mathbf");
	});

	it("leaves prices, shell variables and escaped dollars alone", async () => {
		const { ui } = await start([
			question({
				id: "m",
				prompt: "A plan costs $5 per month and $10 per year.",
				options: ["Set $HOME and $PATH", "Pay \\$5 or \\$6", "Between $5 and $10 per seat", "none"],
				correctAnswer: "none",
			}),
		]);

		const screen = ui.screen(100);
		expect(screen).toContain("A plan costs $5 per month and $10 per year.");
		expect(screen).toContain("Set $HOME and $PATH");
		expect(screen).toContain("Pay $5 or $6");
		expect(screen).toContain("Between $5 and $10 per seat");
	});
});

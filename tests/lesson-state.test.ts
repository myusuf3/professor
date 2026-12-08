import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lessonState from "../extensions/lesson-state.ts";
import { createMockPi, makeCtx, todaysDateString } from "./helpers.ts";

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "professor-state-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function create() {
	const mock = createMockPi();
	lessonState(mock.pi as never);
	return mock;
}

/** Deliver a finished quiz to the extension the way pi does, returning any change to the result. */
function quizResult(mock: ReturnType<typeof create>, details: unknown, content = "Score: …") {
	return mock.handlers.get("tool_result")!({
		type: "tool_result",
		toolName: "quiz",
		toolCallId: "call-1",
		input: {},
		content: [{ type: "text", text: content }],
		details,
		isError: false,
	}) as { content?: { type: string; text: string }[] } | undefined;
}

function isoDate(ts: string): string {
	return ts.slice(0, 10);
}

describe("lesson_state — open creates durable state", () => {
	it("writes real created/updated ISO timestamps (not hallucinated dates)", async () => {
		const mock = create();
		const tool = mock.tools.get("lesson_state")!;

		await tool.execute(
			"id",
			{ action: "open", topic: "Differential forms", goal: "Derive Stokes' theorem" },
			null,
			null,
			makeCtx(dir),
		);

		const stateFile = path.join(dir, "lessons", "differential-forms", "state.json");
		expect(fs.existsSync(stateFile)).toBe(true);

		const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		expect(state.topic).toBe("Differential forms");
		expect(new Date(state.createdAt).toString()).not.toBe("Invalid Date");
		expect(new Date(state.updatedAt).toString()).not.toBe("Invalid Date");
		// the timestamps reflect the real calendar date, not a placeholder
		expect(isoDate(state.createdAt)).toBe(todaysDateString());
		expect(isoDate(state.updatedAt)).toBe(todaysDateString());
	});

	it("creates the log-adjacent assets folder for the lesson", async () => {
		const mock = create();
		const tool = mock.tools.get("lesson_state")!;
		await tool.execute(
			"id",
			{ action: "open", topic: "Vector calculus", goal: "Compute line integrals" },
			null,
			null,
			makeCtx(dir),
		);
		expect(fs.existsSync(path.join(dir, "lessons", "vector-calculus", "assets"))).toBe(true);
	});
});

describe("lesson_state — several questions on one node", () => {
	async function planOneNode(mock: ReturnType<typeof create>) {
		const tool = mock.tools.get("lesson_state")!;
		const ctx = makeCtx(dir);
		await tool.execute("id", { action: "open", topic: "OPRF", goal: "Explain blinding" }, null, null, ctx);
		await tool.execute("id", { action: "plan", nodes: [{ id: "oprf", title: "Blinding", deps: [] }] }, null, null, ctx);
		return path.join(dir, "lessons", "oprf", "state.json");
	}

	function finishQuiz(mock: ReturnType<typeof create>, answers: { correct: boolean; idk?: boolean }[]) {
		quizResult(mock, {
			questions: answers.map(() => ({ id: "oprf" })),
			answers: answers.map((a, i) => ({ id: "oprf", questionIndex: i, correct: a.correct, idk: a.idk ?? false })),
			cancelled: false,
		});
	}

	it("records one attempt per question", async () => {
		const mock = create();
		const stateFile = await planOneNode(mock);
		finishQuiz(mock, [{ correct: true }, { correct: true }]);

		const node = JSON.parse(fs.readFileSync(stateFile, "utf8")).nodes[0];
		expect(node.attempts).toHaveLength(2);
		expect(node.status).toBe("verified");
	});

	it("keeps the node pending unless every question on it is correct", async () => {
		const mock = create();
		const stateFile = await planOneNode(mock);
		finishQuiz(mock, [{ correct: true }, { correct: false }]);

		const node = JSON.parse(fs.readFileSync(stateFile, "utf8")).nodes[0];
		expect(node.attempts.map((a: { correct: boolean }) => a.correct)).toEqual([true, false]);
		expect(node.status).toBe("pending");
	});

	it("treats I don't know on any question as not yet verified", async () => {
		const mock = create();
		const stateFile = await planOneNode(mock);
		finishQuiz(mock, [{ correct: true }, { correct: false, idk: true }]);

		expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).nodes[0].status).toBe("pending");
	});
});

describe("lesson_state — plan + quiz-driven verification", () => {
	it("commits a plan and auto-verifies a node on a correct quiz answer", async () => {
		const mock = create();
		const tool = mock.tools.get("lesson_state")!;
		const ctx = makeCtx(dir);

		await tool.execute(
			"id",
			{ action: "open", topic: "Limits", goal: "Compute limits of sequences" },
			null,
			null,
			ctx,
		);
		await tool.execute(
			"id",
			{
				action: "plan",
				nodes: [{ id: "n1", title: "Convergence", deps: [] }],
			},
			null,
			null,
			ctx,
		);

		const stateFile = path.join(dir, "lessons", "limits", "state.json");
		let state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		expect(state.nodes[0].status).toBe("pending");

		// simulate the quiz tool finishing, id == node id → auto-verified
		quizResult(mock, {
			questions: [{ id: "n1" }],
			answers: [{ id: "n1", correct: true, idk: false }],
			cancelled: false,
		});

		state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
		expect(state.nodes[0].status).toBe("verified");
		expect(state.nodes[0].attempts).toHaveLength(1);
		// the attempt timestamp is a real ISO date
		expect(new Date(state.nodes[0].attempts[0].at).toString()).not.toBe("Invalid Date");
	});
});

async function openLesson(mock: ReturnType<typeof create>, topic = "Limits") {
	const tool = mock.tools.get("lesson_state")!;
	return tool.execute("id", { action: "open", topic, goal: "Compute limits" }, null, null, makeCtx(dir));
}

async function plan(mock: ReturnType<typeof create>, nodes: Record<string, unknown>[]) {
	return mock.tools.get("lesson_state")!.execute("id", { action: "plan", nodes }, null, null, makeCtx(dir));
}

function readState(topic = "limits") {
	return JSON.parse(fs.readFileSync(path.join(dir, "lessons", topic, "state.json"), "utf8"));
}

function statuses(topic = "limits"): Record<string, string> {
	return Object.fromEntries(readState(topic).nodes.map((n: { id: string; status: string }) => [n.id, n.status]));
}

describe("lesson_state — re-committing the plan", () => {
	it("keeps the status of nodes already in the plan", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [
			{ id: "known", title: "Known", status: "prior" },
			{ id: "a", title: "A", deps: ["known"] },
			{ id: "b", title: "B", deps: ["a"] },
		]);
		await mock.tools.get("lesson_state")!.execute("id", { action: "mark", node: "a", nodeStatus: "verified" }, null, null, makeCtx(dir));

		await plan(mock, [
			{ id: "known", title: "Known" },
			{ id: "a", title: "A", deps: ["known"] },
			{ id: "eps", title: "Epsilon-delta", deps: ["a"] },
			{ id: "b", title: "B", deps: ["eps"] },
		]);

		expect(statuses()).toEqual({ known: "prior", a: "verified", eps: "pending", b: "pending" });
	});

	it("lets an explicit status in the new plan override the old one", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "a", title: "A", status: "prior" }]);

		await plan(mock, [{ id: "a", title: "A", status: "pending" }]);

		expect(statuses()).toEqual({ a: "pending" });
	});
});

describe("lesson_state — plan validation", () => {
	it("rejects a plan whose dependencies form a cycle", async () => {
		const mock = create();
		await openLesson(mock);

		await expect(
			plan(mock, [
				{ id: "a", title: "A", deps: ["c"] },
				{ id: "b", title: "B", deps: ["a"] },
				{ id: "c", title: "C", deps: ["b"] },
			]),
		).rejects.toThrow("dependency cycle: a → c → b → a");
		expect(readState().nodes).toEqual([]);
	});

	it("rejects a node that depends on itself", async () => {
		const mock = create();
		await openLesson(mock);

		await expect(plan(mock, [{ id: "a", title: "A", deps: ["a"] }])).rejects.toThrow("dependency cycle: a → a");
	});
});

function quizOn(answers: [id: string, correct: boolean][]) {
	return {
		questions: answers.map(([id]) => ({ id })),
		answers: answers.map(([id, correct], i) => ({ id, questionIndex: i, correct, idk: false })),
		cancelled: false,
	};
}

describe("lesson_state — a quiz miss reopens a node", () => {
	it("sends a verified node back to pending", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "a", title: "A" }]);
		quizResult(mock, quizOn([["a", true]]));

		quizResult(mock, quizOn([["a", true], ["a", false]]));

		expect(statuses()).toEqual({ a: "pending" });
		expect(readState().nodes[0].attempts).toHaveLength(3);
	});

	it("sends a prior node back to pending", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "known", title: "Known", status: "prior" }]);

		quizResult(mock, quizOn([["known", false]]));

		expect(statuses()).toEqual({ known: "pending" });
	});

	it("leaves a known node alone when every answer on it is correct", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "known", title: "Known", status: "prior" }]);

		quizResult(mock, quizOn([["known", true]]));

		expect(statuses()).toEqual({ known: "prior" });
	});
});

describe("lesson_state — reports a quiz's effect to the model", () => {
	function text(result: ReturnType<typeof quizResult>) {
		return result?.content?.map((c) => c.text).join("\n") ?? "";
	}

	it("names the nodes whose status the quiz changed, after the quiz's own result", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "a", title: "A" }, { id: "b", title: "B", status: "prior" }]);

		const result = quizResult(mock, quizOn([["a", true], ["b", false]]), "Score: 1/2");

		expect(result?.content?.[0].text).toBe("Score: 1/2");
		expect(text(result)).toContain("a → verified");
		expect(text(result)).toContain("b → pending");
	});

	it("warns about question ids that match no plan node, listing the real ones", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "oprf", title: "OPRF" }, { id: "threat-model", title: "Threats" }]);

		const result = quizResult(mock, quizOn([["OPRF", true], ["oprf-2", true]]));

		expect(text(result)).toMatch(/OPRF, oprf-2.*not recorded/);
		expect(text(result)).toContain("oprf, threat-model");
		expect(statuses("limits")).toEqual({ oprf: "pending", "threat-model": "pending" });
	});

	it("says nothing about ids while probing, before a plan is committed", async () => {
		const mock = create();
		await openLesson(mock);

		expect(quizResult(mock, quizOn([["probe-1", false]]))).toBeUndefined();
	});

	it("leaves the result alone when nothing changed", async () => {
		const mock = create();
		await openLesson(mock);
		await plan(mock, [{ id: "a", title: "A", status: "prior" }]);

		expect(quizResult(mock, quizOn([["a", true]]))).toBeUndefined();
	});
});

describe("lesson_state — a completed lesson can be picked up again", () => {
	async function completed(mock: ReturnType<typeof create>) {
		await openLesson(mock);
		await plan(mock, [{ id: "a", title: "A" }]);
		await mock.tools.get("lesson_state")!.execute("id", { action: "complete" }, null, null, makeCtx(dir));
		expect(readState().status).toBe("complete");
	}

	it("reactivates when a new plan is committed", async () => {
		const mock = create();
		await completed(mock);

		await plan(mock, [{ id: "a", title: "A" }, { id: "b", title: "B", deps: ["a"] }]);

		expect(readState().status).toBe("active");
	});

	it("takes a new goal and reactivates when reopened with one", async () => {
		const mock = create();
		await completed(mock);

		await mock.tools
			.get("lesson_state")!
			.execute("id", { action: "open", topic: "Limits", goal: "Prove the squeeze theorem" }, null, null, makeCtx(dir));

		expect(readState()).toMatchObject({ goal: "Prove the squeeze theorem", status: "active" });
	});

	it("stays complete when reopened with its own goal", async () => {
		const mock = create();
		await completed(mock);

		await openLesson(mock);

		expect(readState().status).toBe("complete");
	});
});

describe("lesson_state — legacy flat lessons", () => {
	function writeLegacy(slug: string, goal: string, log: string) {
		const lessons = path.join(dir, "lessons");
		fs.mkdirSync(lessons, { recursive: true });
		fs.writeFileSync(path.join(lessons, `${slug}.md`), log);
		const state = { version: 1, topic: slug, goal, log: `lessons/${slug}.md`, status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", nodes: [], gaps: [] };
		fs.writeFileSync(path.join(lessons, `${slug}.state.json`), JSON.stringify(state));
	}

	async function list(mock: ReturnType<typeof create>) {
		const result = await mock.tools.get("lesson_state")!.execute("id", { action: "list" }, null, null, makeCtx(dir));
		return result.content[0].text;
	}

	it("moves a flat lesson into its own folder", async () => {
		writeLegacy("limits", "OLD", "# Limits (old)\n");

		await list(create());

		expect(readState().goal).toBe("OLD");
		expect(fs.readFileSync(path.join(dir, "lessons", "limits", "lesson.md"), "utf8")).toBe("# Limits (old)\n");
		expect(fs.existsSync(path.join(dir, "lessons", "limits.state.json"))).toBe(false);
	});

	it("never overwrites a lesson folder that already exists", async () => {
		const mock = create();
		await mock.tools
			.get("lesson_state")!
			.execute("id", { action: "open", topic: "Limits", goal: "NEW", log: "lessons/limits/lesson.md" }, null, null, makeCtx(dir));
		fs.writeFileSync(path.join(dir, "lessons", "limits", "lesson.md"), "# Limits (new)\n");
		writeLegacy("limits", "OLD", "# Limits (old)\n");

		const listing = await list(mock);

		expect(readState().goal).toBe("NEW");
		expect(fs.readFileSync(path.join(dir, "lessons", "limits", "lesson.md"), "utf8")).toBe("# Limits (new)\n");
		expect(fs.readFileSync(path.join(dir, "lessons", "limits.md"), "utf8")).toBe("# Limits (old)\n");
		expect(listing).toContain(`lessons/limits.state.json was not migrated: lessons/limits/ already exists`);
	});
});

describe("lesson_state — unreadable state", () => {
	it("names a state file it cannot read instead of hiding the lesson", async () => {
		const mock = create();
		await openLesson(mock);
		fs.writeFileSync(path.join(dir, "lessons", "limits", "state.json"), "");

		const result = await mock.tools.get("lesson_state")!.execute("id", { action: "list" }, null, null, makeCtx(dir));

		expect(result.content[0].text).toContain("lessons/limits/state.json is unreadable");
	});
});

describe("lesson_state — lesson folder names", () => {
	async function open(mock: ReturnType<typeof create>, topic: string) {
		return mock.tools.get("lesson_state")!.execute("id", { action: "open", topic, goal: "Learn it" }, null, null, makeCtx(dir));
	}

	it("gives topics in any script their own folder", async () => {
		const mock = create();
		await open(mock, "Теория групп");
		await open(mock, "线性代数");

		expect(readState("теория-групп").topic).toBe("Теория групп");
		expect(readState("线性代数").topic).toBe("线性代数");
	});

	it("asks for a log path when the topic has nothing to name a folder after", async () => {
		await expect(open(create(), "∂ / ∇")).rejects.toThrow("lessons/<topic-slug>/lesson.md");
		expect(fs.existsSync(path.join(dir, "lessons", "state.json"))).toBe(false);
	});
});

describe("lesson_state — never writes into files that aren't lessons", () => {
	const projectJson = `{"app":"my-tool","counter":3}\n`;

	async function open(params: Record<string, unknown>) {
		return create().tools.get("lesson_state")!.execute("id", { action: "open", ...params }, null, null, makeCtx(dir));
	}

	it("refuses a log path outside lessons/<topic-slug>/", async () => {
		fs.writeFileSync(path.join(dir, "state.json"), projectJson);

		await expect(open({ topic: "Limits", goal: "G", log: "notes.md" })).rejects.toThrow("lessons/<topic-slug>/lesson.md");
		await expect(open({ topic: "Limits", goal: "G", log: "docs/limits/lesson.md" })).rejects.toThrow(
			"lessons/<topic-slug>/lesson.md",
		);
		expect(fs.readFileSync(path.join(dir, "state.json"), "utf8")).toBe(projectJson);
	});

	it("refuses to open a JSON file that isn't lesson state", async () => {
		fs.writeFileSync(path.join(dir, "settings.json"), projectJson);

		await expect(open({ path: "settings.json" })).rejects.toThrow("not a lesson state file");
		expect(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).toBe(projectJson);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import mdlog from "../extensions/mdlog.ts";
import { createMockPi, localDateString, makeCtx } from "./helpers.ts";

// pi's own template loader and expander, so the test sees exactly what pi sends.
const piTemplates = (await import(
	new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js", import.meta.url).href
)) as {
	loadPromptTemplates(options: { cwd: string; agentDir: string; promptPaths: string[]; includeDefaults: boolean }): { templates: unknown[] };
	expandPromptTemplate(text: string, templates: unknown[]): string;
};

function expandProfessorCommand(command: string): string {
	const { templates } = piTemplates.loadPromptTemplates({
		cwd: dir,
		agentDir: path.join(dir, "no-agent-dir"),
		promptPaths: [new URL("../prompts", import.meta.url).pathname],
		includeDefaults: false,
	});
	const expanded = piTemplates.expandPromptTemplate(command, templates);
	expect(expanded, `${command} expands`).not.toBe(command);
	return expanded;
}

let dir: string;
let lessonLog: ReturnType<typeof mdlog>;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "professor-mdlog-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function createLog() {
	const mock = createMockPi();
	lessonLog = mdlog(mock.pi as never);
	return mock;
}

describe("lesson_log — file header date", () => {
	it("stamps today's real date into the header of a newly created log", async () => {
		const mock = createLog();
		const tool = mock.tools.get("lesson_log");
		expect(tool, "lesson_log tool registered").toBeTruthy();

		const logPath = path.join(dir, "lessons", "differential-forms", "lesson.md");
		const result = await tool!.execute("id", { path: logPath, title: "Differential forms" }, null, null, makeCtx(dir));

		const body = fs.readFileSync(logPath, "utf8");
		// header + italic date line, e.g. `# Differential forms\n\n*2026-08-31*\n\n`
		expect(body).toContain(`# Differential forms`);
		expect(body).toContain(`*${localDateString()}*`);
		expect(localDateString()).toMatch(/^\d{4}-\d{2}-\d{2}$/);

		expect(result.content[0].text).toContain(logPath);
	});

	it("stamps the learner's local date, not the UTC one", async () => {
		const tz = process.env.TZ;
		process.env.TZ = "America/Toronto";
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-03-10T02:30:00Z")); // 22:30 on the 9th in Toronto
		try {
			const logPath = await linkLog(createLog());
			expect(logBody(logPath)).toContain("*2026-03-09*");
		} finally {
			vi.useRealTimers();
			process.env.TZ = tz;
		}
	});

	it("does not rewrite the header when re-linking an existing file", async () => {
		const mock = createLog();
		const tool = mock.tools.get("lesson_log")!;
		const logPath = path.join(dir, "lessons", "existing", "lesson.md");

		await tool.execute("id", { path: logPath }, null, null, makeCtx(dir));
		// tamper: simulate a file that already exists with a different header
		fs.appendFileSync(logPath, "some content\n");

		const before = fs.readFileSync(logPath, "utf8");
		await tool.execute("id", { path: logPath }, null, null, makeCtx(dir));
		const after = fs.readFileSync(logPath, "utf8");

		expect(after).toBe(before); // no duplicate header, no new date line
	});
});

describe("lesson_log — quiz results are appended", () => {
	it("appends formatted quiz results via the tool_execution_end event", async () => {
		const mock = createLog();
		const logPath = path.join(dir, "lessons", "topic", "lesson.md");
		await mock.tools.get("lesson_log")!.execute("id", { path: logPath }, null, null, makeCtx(dir));

		const handler = mock.handlers.get("tool_execution_end");
		expect(handler).toBeTruthy();

		const quizDetails = {
			questions: [
				{
					id: "n1",
					label: "n1",
					prompt: "What is 2 + 2?",
					options: ["3", "4", "5"],
					correctIndices: [2],
				},
			],
			answers: [{ id: "n1", selectedIndices: [2], correct: true, idk: false }],
			cancelled: false,
		};

		handler!({
			toolName: "quiz",
			isError: false,
			result: { details: quizDetails },
		});

		const body = fs.readFileSync(logPath, "utf8");
		expect(body).toContain("**Quiz**");
		expect(body).toContain("✅ What is 2 + 2? — 4");
		expect(body).toContain("Score: 1/1");
	});

	it("logs each answer against its own question when questions share an id", async () => {
		const mock = createLog();
		const logPath = path.join(dir, "lessons", "topic", "lesson.md");
		await mock.tools.get("lesson_log")!.execute("id", { path: logPath }, null, null, makeCtx(dir));

		mock.handlers.get("tool_execution_end")!({
			toolName: "quiz",
			isError: false,
			result: {
				details: {
					questions: [
						{ id: "oprf", label: "Q1", prompt: "Which attack does the blind stop?", options: ["server", "wire"], correctIndices: [1] },
						{ id: "oprf", label: "Q2", prompt: "Why unblind?", options: ["rerandomise", "cancel"], correctIndices: [2] },
					],
					answers: [
						{ id: "oprf", questionIndex: 0, selectedIndices: [2], correct: false, idk: false },
						{ id: "oprf", questionIndex: 1, selectedIndices: [2], correct: true, idk: false },
					],
					cancelled: false,
				},
			},
		});

		const body = fs.readFileSync(logPath, "utf8");
		expect(body).toContain("❌ Which attack does the blind stop? — answered *wire*, correct: **server**");
		expect(body).toContain("✅ Why unblind? — cancel");
		expect(body).toContain("Score: 1/2");
	});

	it("ignores non-quiz tool results when logging", async () => {
		const mock = createLog();
		const logPath = path.join(dir, "lessons", "topic", "lesson.md");
		await mock.tools.get("lesson_log")!.execute("id", { path: logPath }, null, null, makeCtx(dir));

		const handler = mock.handlers.get("tool_execution_end")!;
		handler({ toolName: "some_other_tool", isError: false, result: { details: {} } });

		const body = fs.readFileSync(logPath, "utf8");
		expect(body).not.toContain("**Quiz**");
	});
});

describe("lesson_log — description regression guard", () => {
	it("suggests a per-lesson folder path with no hardcoded date", () => {
		const mock = createLog();
		const tool = mock.tools.get("lesson_log")!;
		// the path example must be the folder layout, matching lesson_state's requirement
		expect(tool.description).toContain("lessons/<...>/lesson.md".replace("<...>", "differential-forms"));
		// and it must NOT contain a stale, hardcoded ISO-ish date embedded in a filename
		expect(tool.description).not.toMatch(/20\d\d-\d\d-\d\d/);
		// date responsibility is explicit: the tool stamps it, the model need not invent one
		expect(tool.description).toMatch(/date/i);
	});
});

type Entry = Record<string, unknown>;

function message(role: string, text: string, extra: Record<string, unknown> = {}): Entry {
	return { type: "message", message: { role, content: [{ type: "text", text }], ...extra } };
}

/** Link a fresh log with the given session history, which backfills into it. */
async function linkLog(mock: ReturnType<typeof createLog>, history: Entry[] = []) {
	const logPath = path.join(dir, "lessons", "topic", "lesson.md");
	const ctx = { ...makeCtx(dir), sessionManager: { getBranch: () => history } };
	await mock.tools.get("lesson_log")!.execute("id", { path: logPath }, null, null, ctx);
	return logPath;
}

function logBody(logPath: string) {
	return fs.readFileSync(logPath, "utf8");
}

describe("lesson_log — what counts as the learner's words", () => {
	it("keeps only what the learner typed after /skill:teach", async () => {
		const expanded =
			'<skill name="teach" location="/pkg/skills/teach/SKILL.md">\nReferences are relative to /pkg/skills/teach.\n\n# Teach\n\n## Phase 0\n</skill>\n\nexplain OPAQUE';
		const logPath = await linkLog(createLog(), [message("user", expanded)]);

		const body = logBody(logPath);
		expect(body).toContain("> explain OPAQUE");
		expect(body).not.toContain("Phase 0");
	});

	it.each(["/teach OPAQUE key exchange", "/lesson opaque"])("logs %s as typed, not the template it expands to", async (command) => {
		const logPath = await linkLog(createLog(), [message("user", expandProfessorCommand(command))]);

		const body = logBody(logPath);
		expect(body).toContain(`> ${command}`);
		expect(body).not.toContain("SKILL.md");
	});

	it("logs a bare template command without arguments", async () => {
		const logPath = await linkLog(createLog(), [message("user", expandProfessorCommand("/lesson"))]);

		expect(logBody(logPath)).toContain("> /lesson\n");
	});
});

describe("lesson_log — /log off", () => {
	it("stays off after the session reloads", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);
		await (mock.commands.get("log")!.handler as (args: string, ctx: unknown) => Promise<void>)("off", makeCtx(dir));
		const history = mock.entries.map((e) => ({ type: "custom", customType: e.type, data: e.data }));
		const before = logBody(logPath);

		const reloaded = createLog();
		reloaded.handlers.get("session_start")!({}, { ...makeCtx(dir), sessionManager: { getBranch: () => history } });
		reloaded.handlers.get("message_end")!({ message: { role: "user", content: [{ type: "text", text: "hello" }] } });

		expect(logBody(logPath)).toBe(before);
	});
});

describe("lesson_log — failed responses", () => {
	const failed = { stopReason: "error", errorMessage: "overloaded" };

	it("skips a response that errored before pi retried it", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);

		const end = mock.handlers.get("message_end")!;
		end(message("assistant", "## Node 4\n\nThe blind hides", failed));
		end(message("assistant", "## Node 4\n\nThe blind hides the password", { stopReason: "stop" }));

		expect(logBody(logPath).match(/## Node 4/g)).toHaveLength(1);
	});

	it("skips it when backfilling, too", async () => {
		const logPath = await linkLog(createLog(), [
			message("assistant", "## Node 4\n\nThe blind hides", failed),
			message("assistant", "## Node 4\n\nThe blind hides the password", { stopReason: "stop" }),
		]);

		expect(logBody(logPath).match(/## Node 4/g)).toHaveLength(1);
	});
});

describe("lesson_log — a write that fails", () => {
	it("names the file it could not write", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);
		fs.rmSync(logPath);
		fs.mkdirSync(logPath);

		expect(() => mock.handlers.get("message_end")!(message("user", "hello"))).toThrow(`mdlog: failed to write ${logPath}`);
	});
});

describe("lesson_log — ask_user_question answers", () => {
	const askedGoal = {
		status: "answered",
		question: "What do you want to be able to do?",
		mode: "single-select",
		answers: [{ type: "option", label: "Explain why the server never sees the password", value: "explain", index: 1 }],
	};

	function asked(mock: ReturnType<typeof createLog>, details: unknown) {
		mock.handlers.get("tool_execution_end")!({ toolName: "ask_user_question", isError: false, result: { details } });
	}

	it("logs the question and the learner's answer", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);

		asked(mock, askedGoal);

		expect(logBody(logPath)).toContain(
			"**Asked:** What do you want to be able to do?\n\n> Explain why the server never sees the password\n",
		);
	});

	it("lists every choice of a multi-select answer", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);

		asked(mock, {
			status: "answered",
			question: "Which threats matter to you?",
			mode: "multi-select",
			answers: [
				{ type: "option", label: "Server breach", value: "breach", index: 1 },
				{ type: "other", label: "Phishing", value: "Phishing" },
			],
		});

		expect(logBody(logPath)).toContain("**Asked:** Which threats matter to you?\n\n> - Server breach\n> - Phishing\n");
	});

	it("logs nothing for a question the learner dismissed", async () => {
		const mock = createLog();
		const logPath = await linkLog(mock);

		asked(mock, { ...askedGoal, status: "cancelled", answers: [] });

		expect(logBody(logPath)).not.toContain("**Asked:**");
	});

	it("backfills answers given before the log was linked", async () => {
		const logPath = await linkLog(createLog(), [
			{ type: "message", message: { role: "toolResult", toolName: "ask_user_question", isError: false, content: [], details: askedGoal } },
		]);

		expect(logBody(logPath)).toContain("> Explain why the server never sees the password");
	});
});

describe("lesson_log — conversation rendering", () => {
	it("leaves text for pi to render, math included", () => {
		const mock = createLog();
		const shown = (markdown: string) => mock.markdownTransformers.reduce((text, transform) => transform(text), markdown);

		for (const markdown of [
			"The plan costs $5 per month and $10 per year.",
			"Set $HOME and then $PATH before running it.",
			"$\\texttt{verify}(p, R) \\in \\{\\text{yes}, \\text{no}\\}$",
		]) {
			expect(shown(markdown)).toBe(markdown);
		}
	});
});

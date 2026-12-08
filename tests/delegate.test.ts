import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDelegate, resolvePiInvocation } from "../extensions/delegate.ts";
import { plainTheme } from "./dialog-harness.ts";
import { createMockPi } from "./helpers.ts";

const fakePi = path.join(import.meta.dirname, "fixtures", "fake-pi.mjs");
const runFakePi = (args: string[]) => ({ command: process.execPath, args: [fakePi, ...args] });

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "professor-delegate-test-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

interface TaskSpec {
	mode: string;
	text?: string;
	argvFile?: string;
	[key: string]: unknown;
}

interface DelegateResult {
	content: { type: "text"; text: string }[];
	details: {
		results: { agent: string; exitCode: number | null; output: string; turns: number; cost: number }[];
	};
}

function setup({ piInvocation = runFakePi, modelInput = ["text", "image"] } = {}) {
	const mock = createMockPi();
	createDelegate({ piInvocation, killGraceMs: 200 })(mock.pi as never);
	const tool = mock.tools.get("delegate")!;
	const ctx = {
		cwd: dir,
		model: { provider: "fake", id: "model-1", input: modelInput },
		thinkingLevel: "low",
	};
	const run = (params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: (update: DelegateResult) => void) =>
		tool.execute("call-1", params, signal, onUpdate, ctx as never) as unknown as Promise<DelegateResult>;
	return { tool, run };
}

const task = (spec: TaskSpec) => JSON.stringify(spec);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await sleep(20);
	}
}

describe("delegate", () => {
	it("returns a single agent's final report", async () => {
		const { run } = setup();
		const result = await run({ agent: "researcher", task: task({ mode: "ok", text: "CONFIRMED: all good" }) });
		expect(result.content[0].text).toBe("CONFIRMED: all good");
		expect(result.details.results[0]).toMatchObject({ agent: "researcher", exitCode: 0, turns: 1 });
		expect(result.details.results[0].cost).toBeCloseTo(0.01);
	});

	it("runs the child in JSON print mode with the agent's tools, prompt and the parent's model", async () => {
		const { run } = setup();
		const argvFile = path.join(dir, "argv.json");
		await run({ agent: "researcher", task: task({ mode: "ok", argvFile }) });
		const argv: string[] = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		expect(argv.slice(0, 4)).toEqual(["--mode", "json", "-p", "--no-session"]);
		expect(argv[argv.indexOf("--model") + 1]).toBe("fake/model-1");
		expect(argv[argv.indexOf("--thinking") + 1]).toBe("low");
		expect(argv[argv.indexOf("--tools") + 1].split(",")).toEqual(
			expect.arrayContaining(["read", "bash", "grep", "find", "ls"]),
		);
		expect(argv).toContain("--append-system-prompt");
		expect(argv.at(-1)).toMatch(/^Task: /);
	});

	it("lets the researcher use pi-web-access's search and fetch tools", async () => {
		const { run } = setup();
		const argvFile = path.join(dir, "argv.json");
		await run({ agent: "researcher", task: task({ mode: "ok", argvFile }) });
		const argv: string[] = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		expect(argv[argv.indexOf("--tools") + 1].split(",")).toEqual(
			expect.arrayContaining(["web_search", "fetch_content"]),
		);
	});

	it("keeps the user's skills and prompt templates out of the child's context", async () => {
		const { run } = setup();
		const argvFile = path.join(dir, "argv.json");
		await run({ agent: "researcher", task: task({ mode: "ok", argvFile }) });
		const argv: string[] = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		expect(argv).toEqual(expect.arrayContaining(["--no-skills", "--no-prompt-templates"]));
	});

	it("loads the SVG tools into the svg-artist child", async () => {
		const { run } = setup();
		const argvFile = path.join(dir, "argv.json");
		await run({ agent: "svg-artist", task: task({ mode: "ok", argvFile }) });
		const argv: string[] = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		expect(argv[argv.indexOf("-e") + 1]).toMatch(/lib[\\/]visual-tools[\\/]svg-tools\.ts$/);
		expect(argv[argv.indexOf("--tools") + 1]).toBe("write_svg,edit_svg,render_svg");
	});

	it("reports parallel tasks in order under a header each", async () => {
		const { run } = setup();
		const result = await run({
			tasks: [
				{ agent: "researcher", task: task({ mode: "slow", text: "first report", delayMs: 200 }) },
				{ agent: "researcher", task: task({ mode: "ok", text: "second report" }) },
			],
		});
		const text = result.content[0].text;
		expect(text).toMatch(/^## researcher: .*\n\nfirst report\n\n## researcher: .*\n\nsecond report$/);
	});

	it("flags a failed task among successful ones", async () => {
		const { run } = setup();
		const result = await run({
			tasks: [
				{ agent: "researcher", task: task({ mode: "ok", text: "good report" }) },
				{ agent: "researcher", task: task({ mode: "exit-code", stderr: "provider exploded\n" }) },
			],
		});
		const text = result.content[0].text;
		expect(text).toContain("good report");
		expect(text).toMatch(/FAILED[\s\S]*provider exploded/);
	});

	it("fails the call when every task fails", async () => {
		const { run } = setup();
		await expect(run({ agent: "researcher", task: task({ mode: "exit-code", stderr: "no key\n" }) })).rejects.toThrow(
			/All subagents failed[\s\S]*no key/,
		);
	});

	it("rejects a call with neither a single task nor a task list", async () => {
		const { run } = setup();
		await expect(run({})).rejects.toThrow(/Provide \{agent, task\}/);
	});

	describe("a child whose model call fails", () => {
		const failingRuns = [
			{ mode: "error-stop", reason: /429 rate limited/ },
			{ mode: "length-stop", reason: /output token limit/ },
			{ mode: "aborted-stop", reason: /aborted/ },
			{ mode: "self-kill", reason: /killed by SIGKILL/ },
		];

		for (const { mode, reason } of failingRuns) {
			it(`fails the call when the only task fails (${mode})`, async () => {
				const { run } = setup();
				await expect(run({ agent: "researcher", task: task({ mode }) })).rejects.toThrow(reason);
			});

			it(`marks the task failed and keeps its partial output (${mode})`, async () => {
				const { run } = setup();
				const result = await run({
					tasks: [
						{ agent: "researcher", task: task({ mode: "ok", text: "good report" }) },
						{ agent: "researcher", task: task({ mode }) },
					],
				});
				const [, failed] = result.content[0].text.split(/^## /m).slice(1);
				expect(failed).toMatch(/FAILED/);
				expect(failed).toMatch(reason);
				expect(failed).toMatch(/Partial output before the failure:\n\S/);
			});
		}

		it("reports the final reply when an earlier attempt failed and pi retried", async () => {
			const { run } = setup();
			const result = await run({ agent: "researcher", task: task({ mode: "retried", text: "final report" }) });
			expect(result.content[0].text).toBe("final report");
		});

		it("shows the task as failed with its reason", async () => {
			const { run, tool } = setup();
			const result = await run({
				tasks: [
					{ agent: "researcher", task: task({ mode: "ok" }) },
					{ agent: "researcher", task: task({ mode: "error-stop" }) },
				],
			});
			const lines = (
				tool.renderResult!(result, { expanded: false }, plainTheme) as { render(width: number): string[] }
			).render(80);
			expect(lines.map((l) => l.trim())).toEqual(
				expect.arrayContaining([expect.stringMatching(/^✓ researcher/), expect.stringMatching(/^✗ researcher/)]),
			);
			expect(lines.join("\n")).toContain("429 rate limited");
		});
	});

	it("shows a parallel task as finished while the others are still running", async () => {
		const { run } = setup();
		const snapshots: { states: (number | null)[]; slowTurns: number }[] = [];
		await run(
			{
				tasks: [
					{ agent: "researcher", task: task({ mode: "ok" }) },
					{ agent: "researcher", task: task({ mode: "slow", delayMs: 1000 }) },
				],
			},
			undefined,
			(update) =>
				snapshots.push({
					states: update.details.results.map((r) => r.exitCode),
					slowTurns: update.details.results[1].turns,
				}),
		);
		expect(snapshots).toContainEqual({ states: [0, null], slowTurns: 0 });
	});

	it("keeps a multi-byte character intact when it arrives split across output chunks", async () => {
		const { run } = setup();
		const result = await run({ agent: "researcher", task: task({ mode: "multibyte" }) });
		expect(result.content[0].text).toBe("∂".repeat(40000));
	});

	it("force-kills a child that ignores SIGTERM when the call is aborted, and cleans up", async () => {
		const { run } = setup();
		const argvFile = path.join(dir, "argv.json");
		const pidFile = path.join(dir, "pid");
		const controller = new AbortController();
		const result = run({ agent: "researcher", task: task({ mode: "ignore-term", argvFile, pidFile }) }, controller.signal);
		result.catch(() => {});
		await until(() => fs.existsSync(pidFile));
		controller.abort();

		const settled = await Promise.race([result.then(() => "resolved", () => "rejected"), sleep(3000).then(() => "hung")]);
		expect(settled).toBe("rejected");
		await expect(result).rejects.toThrow(/aborted/);

		const pid = Number(fs.readFileSync(pidFile, "utf8"));
		expect(() => process.kill(pid, 0)).toThrow();
		const argv: string[] = JSON.parse(fs.readFileSync(argvFile, "utf8"));
		const promptFile = argv[argv.indexOf("--append-system-prompt") + 1];
		expect(fs.existsSync(path.dirname(promptFile))).toBe(false);
	});

	describe("with a model that cannot read images", () => {
		it("refuses the svg-artist, which has to see its renders, without starting it", async () => {
			const { run } = setup({ modelInput: ["text"] });
			const argvFile = path.join(dir, "argv.json");
			await expect(run({ agent: "svg-artist", task: task({ mode: "ok", argvFile }) })).rejects.toThrow(
				/svg-artist: .*fake\/model-1 .*does not accept images/,
			);
			expect(fs.existsSync(argvFile)).toBe(false);
		});

		it("still runs the researcher", async () => {
			const { run } = setup({ modelInput: ["text"] });
			const result = await run({ agent: "researcher", task: task({ mode: "ok", text: "report" }) });
			expect(result.content[0].text).toBe("report");
		});
	});

	it("says why a child could not be started", async () => {
		const { run } = setup({ piInvocation: (args) => ({ command: path.join(dir, "no-such-pi"), args }) });
		await expect(run({ agent: "researcher", task: task({ mode: "ok" }) })).rejects.toThrow(
			/researcher: could not start pi: .*ENOENT/,
		);
	});
});

describe("resolvePiInvocation", () => {
	const args = ["--mode", "json"];

	it("reruns the script the parent pi was started from", () => {
		expect(
			resolvePiInvocation(args, { execPath: "/usr/bin/node", script: "/opt/pi/cli.js", scriptExists: () => true }),
		).toEqual({ command: "/usr/bin/node", args: ["/opt/pi/cli.js", ...args] });
	});

	it("reruns a standalone pi binary directly", () => {
		expect(
			resolvePiInvocation(args, { execPath: "/usr/local/bin/pi", script: "/$bunfs/root/pi", scriptExists: () => true }),
		).toEqual({ command: "/usr/local/bin/pi", args });
	});

	it("falls back to pi on PATH when the parent's entry point is unknown", () => {
		expect(resolvePiInvocation(args, { execPath: "/usr/bin/node", script: undefined, scriptExists: () => false })).toEqual(
			{ command: "pi", args },
		);
	});
});

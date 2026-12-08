import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import delegate from "../extensions/delegate.ts";
import { createMockPi } from "./helpers.ts";

const fixtures = path.join(import.meta.dirname, "fixtures");
const originalPath = process.env.PATH;

beforeAll(() => {
	process.env.PATH = `${path.join(fixtures, "bin")}${path.delimiter}${originalPath}`;
});

afterAll(() => {
	process.env.PATH = originalPath;
});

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

function setup() {
	const mock = createMockPi();
	delegate(mock.pi as never);
	const tool = mock.tools.get("delegate")!;
	const ctx = {
		cwd: dir,
		model: { provider: "fake", id: "model-1", input: ["text", "image"] },
		thinkingLevel: "low",
	};
	const run = (params: Record<string, unknown>, signal?: AbortSignal) =>
		tool.execute("call-1", params, signal, undefined, ctx as never) as unknown as Promise<DelegateResult>;
	return { tool, run };
}

const task = (spec: TaskSpec) => JSON.stringify(spec);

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
});

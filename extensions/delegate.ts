/**
 * delegate — run professor's subagents (researcher, svg-artist) as
 * isolated child `pi` processes.
 *
 * Agent definitions ship with this package in ../agents/*.md
 * (YAML frontmatter: name, description, tools, model; body = system prompt).
 * Children run in JSON mode; their NDJSON event stream is parsed to
 * stream progress into the parent tool row.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type Api, type Model, StringEnum } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	getMarkdownTheme,
	parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_PARALLEL = 4;
const OUTPUT_CAP = 50 * 1024;

// Extension-provided tools live in files the child pi process must load
// explicitly with -e. An agent whose frontmatter `tools:` names one of these
// gets the owning extension file injected (lib/, so the teacher's own session
// never loads them).
const SVG_TOOLS_PATH = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"lib",
	"visual-tools",
	"svg-tools.ts",
);
const TOOL_EXTENSIONS: Record<string, string> = {
	write_svg: SVG_TOOLS_PATH,
	edit_svg: SVG_TOOLS_PATH,
	render_svg: SVG_TOOLS_PATH,
};

// Tools whose results are images the agent must look at. On a model without
// image input pi replaces them with a placeholder, so the agent works blind.
const IMAGE_RESULT_TOOLS = new Set(["render_svg"]);

interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
}

interface TaskResult {
	agent: string;
	task: string;
	output: string;
	exitCode: number | null; // null while running
	stderr: string;
	turns: number;
	cost: number;
	/** Why the run failed, when the child's exit code and stderr do not say. */
	error?: string;
}

interface DelegateDetails {
	results: TaskResult[];
}

export interface PiInvocation {
	command: string;
	args: string[];
}

interface PiRuntime {
	execPath: string;
	script: string | undefined;
	scriptExists: (file: string) => boolean;
}

/**
 * The command that starts the same pi as the one running this extension, so a
 * child never picks up a different pi (or none) from PATH. Bun-compiled pi
 * binaries report a virtual entry script and are rerun directly.
 */
export function resolvePiInvocation(args: string[], runtime: PiRuntime): PiInvocation {
	const { execPath, script } = runtime;
	const isBunVirtualScript =
		script !== undefined && (script.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script));
	if (script && !isBunVirtualScript && runtime.scriptExists(script)) {
		return { command: execPath, args: [script, ...args] };
	}
	if (!/^(node|bun)(\.exe)?$/i.test(path.basename(execPath))) return { command: execPath, args };
	return { command: "pi", args };
}

const currentPi = (args: string[]): PiInvocation =>
	resolvePiInvocation(args, { execPath: process.execPath, script: process.argv[1], scriptExists: fs.existsSync });

export interface DelegateOptions {
	/** Builds the command that starts a child pi; defaults to rerunning the current pi. */
	piInvocation?: (args: string[]) => PiInvocation;
	/** How long an aborted child gets to exit after SIGTERM before it is killed. */
	killGraceMs?: number;
}

type ChildRunner = Required<DelegateOptions>;

type AgentFrontmatter = Record<string, unknown> & {
	name?: string;
	description?: string;
	tools?: string | string[];
	model?: string;
};

function loadAgents(): AgentConfig[] {
	const agentsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");
	if (!fs.existsSync(agentsDir)) return [];
	return fs
		.readdirSync(agentsDir)
		.filter((f) => f.endsWith(".md"))
		.map((f) => {
			const raw = fs.readFileSync(path.join(agentsDir, f), "utf8");
			const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(raw);
			const tools =
				typeof frontmatter.tools === "string"
					? frontmatter.tools.split(/[\s,]+/).filter(Boolean)
					: frontmatter.tools;
			return {
				name: frontmatter.name ?? path.basename(f, ".md"),
				description: frontmatter.description ?? "",
				tools,
				model: frontmatter.model,
				systemPrompt: body.trim(),
			};
		});
}

async function runAgent(
	agent: AgentConfig,
	task: string,
	cwd: string,
	defaults: { model?: string; thinkingLevel?: string },
	signal: AbortSignal | undefined,
	result: TaskResult,
	onProgress: () => void,
	runner: ChildRunner,
): Promise<void> {
	// The user's skills (professor's own teach skill among them) and prompt
	// templates would only pull a subagent away from its role prompt.
	const args = ["--mode", "json", "-p", "--no-session", "--no-skills", "--no-prompt-templates"];
	const model = agent.model ?? defaults.model;
	if (model) args.push("--model", model);
	if (!agent.model && defaults.thinkingLevel) args.push("--thinking", defaults.thinkingLevel);
	if (agent.tools?.length) {
		args.push("--tools", agent.tools.join(","));
		const extPaths = new Set(
			agent.tools.map((t) => TOOL_EXTENSIONS[t]).filter((p): p is string => p !== undefined),
		);
		for (const extPath of extPaths) args.push("-e", extPath);
	}

	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "professor-"));
	let wasAborted = false;
	const lastStop: StopInfo = {};
	try {
		const promptPath = path.join(tmpDir, "prompt.md");
		await fs.promises.writeFile(promptPath, agent.systemPrompt, { encoding: "utf8", mode: 0o600 });
		args.push("--append-system-prompt", promptPath);
		args.push(`Task: ${task}`);

		const outcome = await new Promise<ChildOutcome>((resolve) => {
			const invocation = runner.piInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: {
					type?: string;
					message?: {
						role?: string;
						content?: unknown;
						usage?: { cost?: { total?: number } };
						stopReason?: string;
						errorMessage?: string;
					};
				};
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type === "message_end" && event.message?.role === "assistant") {
					result.turns++;
					result.cost += event.message.usage?.cost?.total ?? 0;
					lastStop.reason = event.message.stopReason;
					lastStop.errorMessage = event.message.errorMessage;
					const content = event.message.content;
					if (Array.isArray(content)) {
						const text = content
							.filter((b): b is { type: "text"; text: string } => b?.type === "text")
							.map((b) => b.text)
							.join("\n");
						if (text.trim()) result.output = text.slice(0, OUTPUT_CAP);
					}
					onProgress();
				}
			};

			proc.stdout.setEncoding("utf8");
			proc.stderr.setEncoding("utf8");
			proc.stdout.on("data", (data: string) => {
				buffer += data;
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr.on("data", (data: string) => {
				result.stderr += data;
			});
			// proc.killed only says a signal was sent, so track the exit itself.
			let exited = false;
			let killTimer: NodeJS.Timeout | undefined;
			const kill = () => {
				wasAborted = true;
				proc.kill("SIGTERM");
				killTimer = setTimeout(() => {
					if (!exited) proc.kill("SIGKILL");
				}, runner.killGraceMs);
			};
			const finish = (outcome: ChildOutcome) => {
				clearTimeout(killTimer);
				signal?.removeEventListener("abort", kill);
				resolve(outcome);
			};
			proc.on("exit", () => {
				exited = true;
			});
			proc.on("close", (code, signalName) => {
				if (buffer.trim()) processLine(buffer);
				finish({ code, signal: signalName });
			});
			proc.on("error", (err) => {
				result.error = `could not start pi: ${err.message}`;
				finish({ code: null, signal: null });
			});

			if (signal?.aborted) kill();
			else signal?.addEventListener("abort", kill, { once: true });
		});
		result.exitCode = outcome.code;
		if (wasAborted) throw new Error("Subagent aborted");
		result.error ??= describeFailure(outcome, lastStop, result.stderr);
		onProgress();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

interface ChildOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
}

/** How the child's last model reply ended. */
interface StopInfo {
	reason?: string;
	errorMessage?: string;
}

/**
 * pi's JSON mode exits 0 even when the model call failed, so the last reply's
 * stop reason matters as much as the exit status.
 */
function describeFailure(outcome: ChildOutcome, stop: StopInfo, stderr: string): string | undefined {
	if (outcome.signal) return `pi was killed by ${outcome.signal}`;
	if (outcome.code !== 0) {
		const tail = stderr.trim().slice(-500);
		return `pi exited with code ${outcome.code}${tail ? `: ${tail}` : ""}`;
	}
	switch (stop.reason) {
		case "error":
			return stop.errorMessage || "the model request failed";
		case "aborted":
			return stop.errorMessage || "the model request was aborted";
		case "length":
			return "the reply was cut off at the model's output token limit";
		default:
			return undefined;
	}
}

type TaskState = "running" | "succeeded" | "failed";

function taskState(r: TaskResult): TaskState {
	if (r.error !== undefined || (r.exitCode !== null && r.exitCode !== 0)) return "failed";
	return r.exitCode === null ? "running" : "succeeded";
}

type ModelInfo = Pick<Model<Api>, "provider" | "id" | "input">;

function imageInputProblem(agent: AgentConfig, model: ModelInfo | undefined): string | undefined {
	if (!model || model.input.includes("image")) return undefined;
	if (!agent.tools?.some((tool) => IMAGE_RESULT_TOOLS.has(tool))) return undefined;
	return `it has to see the images its tools return, but ${model.provider}/${model.id} does not accept images. Switch to a model with image input and retry.`;
}

function failureReason(r: TaskResult): string {
	return r.error ?? (r.stderr.slice(-500) || "no output");
}

function reportBody(r: TaskResult): string {
	if (taskState(r) !== "failed") return r.output || "(no output)";
	const partial = r.output ? `\n\nPartial output before the failure:\n${r.output}` : "";
	return `FAILED: ${failureReason(r)}${partial}`;
}

export function createDelegate(options: DelegateOptions = {}) {
	const runner: ChildRunner = {
		piInvocation: options.piInvocation ?? currentPi,
		killGraceMs: options.killGraceMs ?? 5000,
	};
	return (pi: ExtensionAPI) => registerDelegate(pi, runner);
}

export default createDelegate();

function registerDelegate(pi: ExtensionAPI, runner: ChildRunner) {
	const agents = loadAgents();
	const agentNames = agents.map((a) => a.name);
	if (agentNames.length === 0) return;

	// StringEnum returns a pi-schema Schema, which TypeBox cannot infer through;
	// Unsafe keeps the emitted JSON schema and restores the static string type.
	const agentEnum = (description: string) =>
		Type.Unsafe<string>(StringEnum(agentNames as [string, ...string[]], { description }));

	const TaskItem = Type.Object({
		agent: agentEnum("Agent to run"),
		task: Type.String({ description: "Self-contained task description for the agent" }),
	});

	pi.registerTool({
		name: "delegate",
		label: "Delegate",
		description: [
			"Delegate work to a specialized subagent with its own isolated context.",
			`Available agents: ${agents.map((a) => `${a.name} (${a.description})`).join("; ")}.`,
			"Single mode: {agent, task}. Parallel mode: {tasks: [{agent, task}, ...]} — use parallel for independent fact-checks.",
			"Tasks must be self-contained: the agent sees nothing of this conversation.",
		].join(" "),
		parameters: Type.Object({
			agent: Type.Optional(agentEnum("Agent (single mode)")),
			task: Type.Optional(Type.String({ description: "Task (single mode)" })),
			tasks: Type.Optional(Type.Array(TaskItem, { description: "Tasks to run in parallel" })),
		}),

		async execute(_id, params, signal, onUpdate, ctx) {
			const items: { agent: string; task: string }[] = params.tasks?.length
				? params.tasks
				: params.agent && params.task
					? [{ agent: params.agent, task: params.task }]
					: [];
			if (items.length === 0) throw new Error("Provide {agent, task} or {tasks: [...]}");

			const defaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const results: TaskResult[] = items.map((item) => ({
				agent: item.agent,
				task: item.task,
				output: "",
				exitCode: null,
				stderr: "",
				turns: 0,
				cost: 0,
			}));
			const emit = () =>
				onUpdate?.({
					content: [{ type: "text", text: "(running...)" }],
					details: { results } satisfies DelegateDetails,
				});

			let next = 0;
			const workers = Array.from({ length: Math.min(MAX_PARALLEL, items.length) }, async () => {
				while (next < items.length) {
					const i = next++;
					const agent = agents.find((a) => a.name === items[i].agent)!;
					// An agent that names its own model in frontmatter is trusted to have chosen one that fits.
					const problem = imageInputProblem(agent, agent.model ? undefined : ctx.model);
					if (problem) {
						results[i].error = problem;
						emit();
						continue;
					}
					await runAgent(agent, items[i].task, ctx.cwd, defaults, signal, results[i], emit, runner);
				}
			});
			await Promise.all(workers);

			const failed = results.filter((r) => taskState(r) === "failed");
			if (failed.length === results.length) {
				const summary = failed.map((r) => `${r.agent}: ${failureReason(r)}`).join("; ");
				const partials = failed
					.filter((r) => r.output)
					.map((r) => `Partial output from ${r.agent} before the failure:\n${r.output}`);
				throw new Error([`All subagents failed: ${summary}`, ...partials].join("\n\n"));
			}

			const text = results
				.map((r) => {
					const header = results.length > 1 ? `## ${r.agent}: ${r.task.slice(0, 80)}\n\n` : "";
					return header + reportBody(r);
				})
				.join("\n\n");
			return {
				content: [{ type: "text" as const, text }],
				details: { results } satisfies DelegateDetails,
			};
		},

		renderCall(args, theme) {
			const items = (args.tasks as { agent: string }[]) ?? (args.agent ? [{ agent: args.agent as string }] : []);
			const byAgent = items.map((t) => t.agent).join(", ");
			return new Text(
				theme.fg("toolTitle", theme.bold("delegate ")) + theme.fg("muted", byAgent || "?"),
				0,
				0,
			);
		},

		renderResult(result, options, theme) {
			const details = result.details as DelegateDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			const container = new Container();
			for (const r of details.results) {
				const state = taskState(r);
				const status =
					state === "running"
						? theme.fg("warning", "● running")
						: state === "succeeded"
							? theme.fg("success", "✓")
							: theme.fg("error", "✗");
				container.addChild(
					new Text(`${status} ${theme.fg("accent", r.agent)} ${theme.fg("dim", `${r.turns} turns, $${r.cost.toFixed(3)}`)}`, 0, 0),
				);
				if (state === "failed") container.addChild(new Text(theme.fg("error", failureReason(r)), 2, 0));
				if (options.expanded && r.output) {
					container.addChild(new Markdown(r.output, 2, 0, getMarkdownTheme()));
				}
			}
			return container;
		},
	});
}

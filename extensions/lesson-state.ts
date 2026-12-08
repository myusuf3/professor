/**
 * lesson-state — durable, machine-readable progress tracking for lessons.
 *
 * The lesson log (mdlog) is the learner's artifact; this is the teacher's.
 * Each lesson owns a folder — `lessons/<topic-slug>/` with `lesson.md`,
 * `state.json`, and `assets/` — and state.json records topic, goal, the
 * planned DAG, and per-node verification status with quiz attempt history.
 * A fresh agent session finds it with `lesson_state` (action "list"), opens
 * it, and picks up exactly where the last session stopped — see the
 * "Resuming a lesson" section of the teach skill. Legacy flat-layout
 * lessons (`lessons/<slug>.state.json` + sibling .md) are migrated into
 * folders whenever they are encountered.
 *
 * Quiz results are captured automatically: answers whose question id
 * matches a plan node id are appended to that node's attempt history. A
 * pending node is verified once every question on it in a quiz is correct,
 * and any miss sends a verified or prior node back to pending. Progress
 * survives even if the model never updates state explicitly.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { QuizAnswer, QuizResult } from "../lib/quiz-result.ts";

type NodeStatus = "prior" | "pending" | "verified";

interface Attempt {
	at: string;
	correct: boolean;
	idk: boolean;
	note?: string;
}

interface LessonNode {
	id: string;
	title: string;
	deps: string[];
	status: NodeStatus;
	attempts: Attempt[];
}

interface Gap {
	id: string;
	text: string;
	at: string;
	status: "open" | "covered";
}

interface LessonState {
	version: 1;
	topic: string;
	goal: string;
	log?: string;
	status: "active" | "complete";
	createdAt: string;
	updatedAt: string;
	nodes: LessonNode[];
	gaps: Gap[];
}

const NODE_STATUSES = ["prior", "pending", "verified"] as ["prior", "pending", "verified"];

const Params = Type.Object({
	action: StringEnum(["open", "plan", "mark", "gap", "status", "list", "complete"] as [string, ...string[]], {
		description: [
			"open: create a lesson state file (topic+goal) or load an existing one (path) and make it current.",
			"plan: commit the full node DAG.",
			"mark: set one node's status.",
			"gap: record something the learner flagged as not knowing (text), or mark a gap covered (gap id).",
			"status: read the current lesson's full state.",
			"list: find every lesson state under lessons/ with progress.",
			"complete: mark the current lesson finished once its goal node is verified (a new plan or goal reactivates it).",
		].join(" "),
	}),
	topic: Type.Optional(Type.String({ description: "open: lesson topic" })),
	goal: Type.Optional(Type.String({ description: "open: one-sentence goal understanding (on an existing lesson, a different goal replaces the old one)" })),
	log: Type.Optional(
		Type.String({
			description: "open: markdown lesson log path (lessons/<topic-slug>/lesson.md) — state.json is stored in the same folder",
		}),
	),
	path: Type.Optional(
		Type.String({ description: "open: explicit state file path (e.g. from a previous 'list') to resume" }),
	),
	nodes: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({
					description: "Node id — MUST be reused as the quiz question id when verifying this node",
				}),
				title: Type.String({ description: "Short human-readable concept name" }),
				deps: Type.Optional(Type.Array(Type.String(), { description: "Ids of prerequisite nodes" })),
				status: Type.Optional(
					StringEnum(NODE_STATUSES, {
						description:
							"prior = already mastered per the probe. Omit to keep a node's current status when re-committing (new nodes start pending).",
					}),
				),
			}),
			{ description: "plan: the full dependency-ordered node list (replaces any previous plan)" },
		),
	),
	node: Type.Optional(Type.String({ description: "mark: node id" })),
	text: Type.Optional(Type.String({ description: "gap: what the learner doesn't know, in their words" })),
	gap: Type.Optional(Type.String({ description: "gap: id of a gap to mark covered" })),
	nodeStatus: Type.Optional(StringEnum(NODE_STATUSES, { description: "mark: new status" })),
});

function slugify(s: string): string {
	return s
		.normalize("NFC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 60);
}

function loadState(file: string): LessonState {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (err) {
		throw new Error(`lesson_state: cannot read ${file}: ${err}`);
	}
	let state: LessonState;
	try {
		state = JSON.parse(raw) as LessonState;
	} catch (err) {
		throw new Error(`lesson_state: ${file} is not valid JSON: ${err}`);
	}
	if (typeof state !== "object" || state === null || typeof state.topic !== "string" || !Array.isArray(state.nodes)) {
		throw new Error(`lesson_state: ${file} is not a lesson state file`);
	}
	if (!Array.isArray(state.gaps)) state.gaps = [];
	return state;
}

/** Replace the state file whole: a crash or full disk mid-write leaves the previous version. */
function saveState(file: string, state: LessonState) {
	state.updatedAt = new Date().toISOString();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, "\t")}\n`, "utf8");
		fs.renameSync(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/** A dependency cycle as a path of ids (first id repeated at the end), if the plan has one. */
function findCycle(nodes: { id: string; deps?: string[] }[]): string[] | undefined {
	const deps = new Map(nodes.map((n) => [n.id, n.deps ?? []]));
	const done = new Set<string>();
	const stack: string[] = [];
	const visit = (id: string): string[] | undefined => {
		const onStack = stack.indexOf(id);
		if (onStack >= 0) return [...stack.slice(onStack), id];
		if (done.has(id)) return undefined;
		stack.push(id);
		for (const d of deps.get(id) ?? []) {
			const cycle = visit(d);
			if (cycle) return cycle;
		}
		stack.pop();
		done.add(id);
		return undefined;
	};
	for (const n of nodes) {
		const cycle = visit(n.id);
		if (cycle) return cycle;
	}
	return undefined;
}

/** First pending node whose prerequisites are all satisfied. */
function nextNode(state: LessonState): LessonNode | undefined {
	return state.nodes.find(
		(n) =>
			n.status === "pending" &&
			n.deps.every((d) => state.nodes.find((x) => x.id === d)?.status !== "pending"),
	);
}

interface QuizEffect {
	/** Nodes whose status the quiz changed. */
	changed: { id: string; status: NodeStatus }[];
	/** Question ids that name no plan node, so their answers were not recorded. */
	unknownIds: string[];
	recorded: boolean;
}

/**
 * Append a quiz's answers to the attempt history of the nodes they name.
 * A node counts as known (verified or prior) only while every question on it
 * in a quiz is correct: all correct verifies a pending node, any miss sends a
 * known node back to pending.
 */
function recordQuiz(state: LessonState, answers: QuizAnswer[], at: string): QuizEffect {
	const effect: QuizEffect = { changed: [], unknownIds: [], recorded: false };
	for (const node of state.nodes) {
		const mine = answers.filter((a) => a.id === node.id);
		if (mine.length === 0) continue;
		for (const a of mine) node.attempts.push({ at, correct: a.correct, idk: a.idk, note: a.note });
		const before = node.status;
		if (!mine.every((a) => a.correct)) node.status = "pending";
		else if (node.status === "pending") node.status = "verified";
		if (node.status !== before) effect.changed.push({ id: node.id, status: node.status });
		effect.recorded = true;
	}
	const known = new Set(state.nodes.map((n) => n.id));
	effect.unknownIds = [...new Set(answers.map((a) => a.id).filter((id) => !known.has(id)))];
	return effect;
}

/** What the model should learn about a quiz's effect on the lesson, if anything. */
function describeQuizEffect(state: LessonState, effect: QuizEffect): string | undefined {
	const lines: string[] = [];
	if (effect.changed.length > 0) {
		lines.push(`Lesson state: ${effect.changed.map((c) => `${c.id} → ${c.status}`).join(", ")}.`);
	}
	if (effect.unknownIds.length > 0 && state.nodes.length > 0) {
		lines.push(
			`Question ids ${effect.unknownIds.join(", ")} match no plan node, so those answers were not recorded. ` +
				`Plan node ids: ${state.nodes.map((n) => n.id).join(", ")}.`,
		);
	}
	return lines.length > 0 ? lines.join("\n") : undefined;
}

function summarize(state: LessonState): string {
	const teachable = state.nodes.filter((n) => n.status !== "prior");
	const verified = teachable.filter((n) => n.status === "verified").length;
	if (state.status === "complete") return `${state.topic} — complete (${verified}/${teachable.length})`;
	if (teachable.length === 0) return `${state.topic} — no plan committed yet`;
	const next = nextNode(state);
	const open = state.gaps.filter((g) => g.status === "open").length;
	const gapNote = open > 0 ? `, ${open} open gap${open === 1 ? "" : "s"}` : "";
	return `${state.topic} — ${verified}/${teachable.length} verified${next ? `, next: ${next.id}` : ""}${gapNote}`;
}

function addGap(state: LessonState, text: string): Gap {
	const gap: Gap = {
		id: `g${state.gaps.length + 1}`,
		text,
		at: new Date().toISOString(),
		status: "open",
	};
	state.gaps.push(gap);
	return gap;
}

/** Where a legacy flat state path (`lessons/<slug>.state.json`) lives after migration. */
export function legacyAlt(p: string): string | null {
	if (!p.endsWith(".state.json")) return null;
	return path.join(path.dirname(p), path.basename(p, ".state.json"), "state.json");
}

/**
 * Migrate legacy flat-layout lessons into per-lesson folders:
 * lessons/<slug>.state.json (+ sibling .md log and shared lessons/assets/)
 * → lessons/<slug>/{state.json, lesson.md, assets/}. A legacy lesson whose
 * folder already exists is left where it is rather than overwrite it.
 */
export function migrateLegacyLessons(cwd: string): { moved: { from: string; to: string }[]; skipped: string[] } {
	const dir = path.join(cwd, "lessons");
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return { moved: [], skipped: [] };
	}
	const moved: { from: string; to: string }[] = [];
	const skipped: string[] = [];
	for (const f of entries.filter((f) => f.endsWith(".state.json"))) {
		const from = path.join(dir, f);
		const folder = path.join(dir, path.basename(f, ".state.json"));
		const to = path.join(folder, "state.json");
		if (fs.existsSync(folder)) {
			const rel = (p: string) => path.relative(cwd, p);
			skipped.push(`${rel(from)} was not migrated: ${rel(folder)}/ already exists`);
			continue;
		}
		try {
			const state = loadState(from);
			fs.mkdirSync(path.join(folder, "assets"), { recursive: true });
			const oldLog = state.log
				? path.isAbsolute(state.log)
					? state.log
					: path.join(cwd, state.log)
				: undefined;
			if (oldLog && path.dirname(oldLog) === dir && fs.existsSync(oldLog)) {
				// carry the diagrams the log references from the shared assets/ dir
				const md = fs.readFileSync(oldLog, "utf8");
				for (const m of md.matchAll(/\bassets\/([A-Za-z0-9._-]+)/g)) {
					const asset = path.join(dir, "assets", m[1]);
					if (fs.existsSync(asset)) fs.renameSync(asset, path.join(folder, "assets", m[1]));
				}
				const newLog = path.join(folder, "lesson.md");
				fs.renameSync(oldLog, newLog);
				state.log = newLog;
			}
			saveState(to, state);
			fs.rmSync(from);
			moved.push({ from, to });
		} catch {
			// unreadable/partial lesson — leave it untouched
		}
	}
	try {
		fs.rmdirSync(path.join(dir, "assets")); // only removes it if now empty
	} catch {}
	return { moved, skipped };
}

/** Every lesson under lessons/, most recently updated first, plus anything the learner should know about. */
function scanLessons(cwd: string): { lessons: { file: string; state: LessonState }[]; problems: string[] } {
	const { skipped } = migrateLegacyLessons(cwd);
	const problems = [...skipped];
	const dir = path.join(cwd, "lessons");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return { lessons: [], problems };
	}
	const found: { file: string; state: LessonState }[] = [];
	for (const e of entries.filter((e) => e.isDirectory())) {
		const file = path.join(dir, e.name, "state.json");
		if (!fs.existsSync(file)) continue;
		try {
			found.push({ file, state: loadState(file) });
		} catch (err) {
			problems.push(`${path.relative(cwd, file)} is unreadable (${err instanceof Error ? err.message : err})`);
		}
	}
	found.sort((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));
	return { lessons: found, problems };
}

export default function lessonState(pi: ExtensionAPI) {
	let statePath: string | null = null;

	/** After a migration, follow the current lesson's state file to its new home. */
	function syncStatePath() {
		if (!statePath || fs.existsSync(statePath)) return;
		const alt = legacyAlt(statePath);
		if (alt && fs.existsSync(alt)) {
			statePath = alt;
			pi.appendEntry("lesson-state-target", { path: alt });
		}
	}

	function reconstruct(ctx: { sessionManager: { getBranch(): unknown[] } }) {
		statePath = null;
		for (const entry of ctx.sessionManager.getBranch() as {
			type: string;
			customType?: string;
			data?: { path?: string };
		}[]) {
			if (entry.type === "custom" && entry.customType === "lesson-state-target" && entry.data !== undefined) {
				statePath = entry.data.path ?? null;
			}
		}
	}

	pi.registerTool({
		name: "lesson_state",
		label: "Lesson state",
		description: [
			"Durable lesson progress: topic, goal, the planned concept DAG, and per-node verification status,",
			"stored as JSON next to the lesson log so any future session can resume the lesson exactly where it stopped.",
			"Open (or resume) a lesson, commit the plan as nodes, and statuses update automatically from quiz results",
			"whose question ids match node ids. Use 'list' to discover resumable lessons, 'status' to read progress.",
		].join(" "),
		promptSnippet: "Durable lesson progress tracking (plan DAG + per-node verification) for cross-session resume",
		parameters: Params,

		async execute(_id, params, _signal, _onUpdate, ctx) {
			const ok = (text: string, state?: LessonState) => ({
				content: [{ type: "text" as const, text }],
				details: { path: statePath, summary: state ? summarize(state) : undefined },
			});

			switch (params.action) {
				case "list": {
					const { lessons, problems } = scanLessons(ctx.cwd);
					syncStatePath();
					const lines = lessons.map(
						(f) => `${f.file}\n  ${summarize(f.state)} [${f.state.status}] updated ${f.state.updatedAt}`,
					);
					lines.push(lessons.length === 0 ? "No lesson state files under lessons/." : "Resume one with action 'open' and its path.");
					return ok([...lines, ...problems].join("\n"));
				}

				case "open": {
					let file: string;
					if (params.path) {
						file = path.isAbsolute(params.path) ? params.path : path.join(ctx.cwd, params.path);
						// legacy flat path → migrate everything, then follow the file to its folder
						if (/[^/\\]\.state\.json$/.test(file) && !fs.existsSync(file)) {
							migrateLegacyLessons(ctx.cwd);
							const alt = legacyAlt(file);
							if (alt && fs.existsSync(alt)) file = alt;
						}
					} else if (params.log) {
						const log = path.isAbsolute(params.log) ? params.log : path.join(ctx.cwd, params.log);
						const folder = path.dirname(log);
						if (path.basename(path.dirname(folder)) !== "lessons") {
							throw new Error(
								"Each lesson lives in its own folder — use lessons/<topic-slug>/lesson.md as the log path",
							);
						}
						file = path.join(folder, "state.json");
					} else if (params.topic) {
						const slug = slugify(params.topic);
						if (!slug) {
							throw new Error(
								`Topic '${params.topic}' has no letters or digits to name its folder; pass log as lessons/<topic-slug>/lesson.md`,
							);
						}
						file = path.join(ctx.cwd, "lessons", slug, "state.json");
					} else {
						throw new Error("open requires topic (new lesson), log, or path (resume)");
					}

					let state: LessonState;
					if (fs.existsSync(file)) {
						state = loadState(file);
						if (params.log) state.log = params.log;
						if (params.goal && params.goal !== state.goal) {
							state.goal = params.goal;
							state.status = "active";
						}
					} else {
						if (!params.topic || !params.goal) {
							throw new Error(`No state at ${file} — creating a new lesson requires topic and goal`);
						}
						state = {
							version: 1,
							topic: params.topic,
							goal: params.goal,
							log: params.log,
							status: "active",
							createdAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
							nodes: [],
							gaps: [],
						};
						fs.mkdirSync(path.join(path.dirname(file), "assets"), { recursive: true });
					}
					saveState(file, state);
					statePath = file;
					pi.appendEntry("lesson-state-target", { path: file });
					return ok(`Lesson state: ${file}\n${JSON.stringify(state, null, 2)}`, state);
				}

				case "plan": {
					if (!statePath) throw new Error("No lesson open — call action 'open' first");
					if (!params.nodes?.length) throw new Error("plan requires a non-empty nodes array");
					const ids = new Set<string>();
					for (const n of params.nodes) {
						if (ids.has(n.id)) throw new Error(`Duplicate node id '${n.id}'`);
						ids.add(n.id);
					}
					for (const n of params.nodes) {
						for (const d of n.deps ?? []) {
							if (!ids.has(d)) throw new Error(`Node '${n.id}' depends on unknown node '${d}'`);
						}
					}
					const cycle = findCycle(params.nodes);
					if (cycle) throw new Error(`Plan has a dependency cycle: ${cycle.join(" → ")}`);
					const state = loadState(statePath);
					const old = new Map(state.nodes.map((n) => [n.id, n]));
					state.nodes = params.nodes.map((n) => ({
						id: n.id,
						title: n.title,
						deps: n.deps ?? [],
						status: (n.status as NodeStatus | undefined) ?? old.get(n.id)?.status ?? "pending",
						attempts: old.get(n.id)?.attempts ?? [],
					}));
					state.status = "active";
					saveState(statePath, state);
					return ok(`Plan committed: ${summarize(state)}`, state);
				}

				case "mark": {
					if (!statePath) throw new Error("No lesson open — call action 'open' first");
					if (!params.node || !params.nodeStatus) throw new Error("mark requires node and nodeStatus");
					const state = loadState(statePath);
					const node = state.nodes.find((n) => n.id === params.node);
					if (!node) {
						throw new Error(`Unknown node '${params.node}'. Known: ${state.nodes.map((n) => n.id).join(", ")}`);
					}
					node.status = params.nodeStatus as NodeStatus;
					saveState(statePath, state);
					return ok(`${node.id} → ${node.status}. ${summarize(state)}`, state);
				}

				case "gap": {
					if (!statePath) throw new Error("No lesson open — call action 'open' first");
					const state = loadState(statePath);
					if (params.gap) {
						const g = state.gaps.find((x) => x.id === params.gap);
						if (!g) {
							const open = state.gaps.filter((x) => x.status === "open").map((x) => x.id);
							throw new Error(`Unknown gap '${params.gap}'. Open gaps: ${open.join(", ") || "none"}`);
						}
						g.status = "covered";
						saveState(statePath, state);
						return ok(`Gap ${g.id} covered: ${g.text}. ${summarize(state)}`, state);
					}
					if (!params.text) throw new Error("gap requires text (to record) or gap (id, to mark covered)");
					const g = addGap(state, params.text);
					saveState(statePath, state);
					return ok(`Gap recorded as ${g.id}: ${g.text}`, state);
				}

				case "status": {
					if (!statePath) throw new Error("No lesson open — call action 'open' first (or 'list' to find one)");
					const state = loadState(statePath);
					return ok(JSON.stringify(state, null, 2), state);
				}

				case "complete": {
					if (!statePath) throw new Error("No lesson open");
					const state = loadState(statePath);
					state.status = "complete";
					saveState(statePath, state);
					return ok(`Lesson complete: ${summarize(state)}`, state);
				}

				default:
					throw new Error(`Unknown action '${params.action}'`);
			}
		},

		renderCall(args, theme) {
			return new Text(
				theme.fg("toolTitle", theme.bold("lesson_state ")) + theme.fg("muted", String(args.action ?? "?")),
				0,
				0,
			);
		},

		renderResult(result, _options, theme) {
			const details = result.details as { summary?: string } | undefined;
			if (details?.summary) return new Text(theme.fg("success", `◈ ${details.summary}`), 0, 0);
			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "", 0, 0);
		},
	});

	pi.registerCommand("lessons", {
		description: "List lessons and their progress",
		handler: async (_args, ctx) => {
			const { lessons, problems } = scanLessons(ctx.cwd);
			syncStatePath();
			const lines = lessons.length === 0 ? ["No lessons found under lessons/"] : lessons.map((f) => summarize(f.state));
			ctx.ui.notify([...lines, ...problems].join("\n"), problems.length > 0 ? "warning" : "info");
		},
	});

	pi.registerCommand("gap", {
		description: "Flag something you don't know so the lesson covers it (/gap <what>; bare /gap lists open gaps)",
		handler: async (args, ctx) => {
			if (!statePath) {
				ctx.ui.notify("No lesson open — start one with /teach or pick one up with /resume", "info");
				return;
			}
			const state = loadState(statePath);
			const text = args.trim();
			if (!text) {
				const open = state.gaps.filter((g) => g.status === "open");
				ctx.ui.notify(
					open.length === 0 ? "No open gaps" : open.map((g) => `${g.id}: ${g.text}`).join("\n"),
					"info",
				);
				return;
			}
			const g = addGap(state, text);
			saveState(statePath, state);
			ctx.ui.notify(`Gap ${g.id} noted: ${text} — the teacher will fold it in at the next checkpoint`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => reconstruct(ctx));
	pi.on("session_tree", (_event, ctx) => reconstruct(ctx));

	// Auto-capture quiz evidence: question id == node id → attempt history.
	pi.on("tool_result", (event) => {
		if (!statePath || event.toolName !== "quiz" || event.isError) return;
		const details = event.details as QuizResult | undefined;
		if (!details || details.cancelled || details.answers.length === 0) return;
		let state: LessonState;
		try {
			state = loadState(statePath);
		} catch {
			return;
		}
		const effect = recordQuiz(state, details.answers, new Date().toISOString());
		if (effect.recorded) saveState(statePath, state);
		const note = describeQuizEffect(state, effect);
		if (note) return { content: [...event.content, { type: "text" as const, text: note }] };
	});
}

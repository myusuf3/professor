import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lessonState from "../extensions/lesson-state.ts";
import { createMockPi, makeCtx } from "./helpers.ts";

const disk = vi.hoisted(() => ({ full: false }));

// A disk that fills up mid-write: half the bytes land, then the write fails.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
		if (!disk.full) return actual.writeFileSync(file, data, options);
		const text = String(data);
		actual.writeFileSync(file, text.slice(0, text.length / 2), options);
		throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
	};
	return { ...actual, default: { ...actual, writeFileSync }, writeFileSync };
});

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "professor-durability-"));
});

afterEach(() => {
	disk.full = false;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("lesson_state — a failed write", () => {
	it("leaves the previous state intact", async () => {
		const mock = createMockPi();
		lessonState(mock.pi as never);
		const tool = mock.tools.get("lesson_state")!;
		const ctx = makeCtx(dir);
		await tool.execute("id", { action: "open", topic: "Limits", goal: "Compute limits" }, null, null, ctx);
		await tool.execute("id", { action: "plan", nodes: [{ id: "a", title: "A" }] }, null, null, ctx);

		disk.full = true;
		await expect(
			tool.execute("id", { action: "mark", node: "a", nodeStatus: "verified" }, null, null, ctx),
		).rejects.toThrow("ENOSPC");
		disk.full = false;

		const lessonDir = path.join(dir, "lessons", "limits");
		const state = JSON.parse(fs.readFileSync(path.join(lessonDir, "state.json"), "utf8"));
		expect(state.nodes).toMatchObject([{ id: "a", status: "pending" }]);
		expect(fs.readdirSync(lessonDir).sort()).toEqual(["assets", "state.json"]);
	});
});

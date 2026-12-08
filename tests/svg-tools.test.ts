import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import svgTools from "../lib/visual-tools/svg-tools.ts";
import { createMockPi } from "./helpers.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="white"/></svg>';
const PNG_BYTES = "fake png bytes";

let dir: string;
let bin: string;
const originalPath = process.env.PATH;
const originalTmpdir = process.env.TMPDIR;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "professor-svg-test-"));
	bin = path.join(dir, "bin");
	fs.mkdirSync(bin);
	fs.mkdirSync(path.join(dir, "cwd"));
	fs.mkdirSync(path.join(dir, "tmp"));
	process.env.PATH = bin;
	process.env.TMPDIR = path.join(dir, "tmp");
});

afterEach(() => {
	process.env.PATH = originalPath;
	// Assigning undefined to process.env stores the string "undefined".
	if (originalTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = originalTmpdir;
	fs.rmSync(dir, { recursive: true, force: true });
});

/** Installs a fake renderer on PATH; `body` is a node script given argv as `args`. */
function fakeRenderer(name: string, body: string) {
	const file = path.join(bin, name);
	fs.writeFileSync(file, `#!${process.execPath}\nconst args = process.argv.slice(2);\nconst fs = require("node:fs");\n${body}\n`);
	fs.chmodSync(file, 0o755);
}

const writesPng = `fs.writeFileSync(args.at(-1), ${JSON.stringify(PNG_BYTES)});`;
const rsvgWritesPng = `fs.writeFileSync(args[args.indexOf("-o") + 1], ${JSON.stringify(PNG_BYTES)});`;
const fails = (message: string) => `process.stderr.write(${JSON.stringify(message)}); process.exit(1);`;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface ToolResult {
	content: Content[];
	details?: Record<string, unknown>;
}

function setup() {
	const mock = createMockPi();
	svgTools(mock.pi as never);
	const ctx = { cwd: path.join(dir, "cwd") };
	const call = (name: string, params: Record<string, unknown> = {}, signal?: AbortSignal) =>
		mock.tools.get(name)!.execute("call-1", params, signal, undefined, ctx as never) as unknown as Promise<ToolResult>;
	return { call, mock, cwd: ctx.cwd };
}

const textOf = (result: ToolResult) =>
	result.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join("\n");

describe("write_svg", () => {
	it("rejects an empty or non-SVG source", async () => {
		const { call } = setup();
		await expect(call("write_svg", { source: "  " })).rejects.toThrow(/non-empty/);
		await expect(call("write_svg", { source: "<div/>" })).rejects.toThrow(/<svg>/);
	});
});

describe("edit_svg", () => {
	it("replaces text that occurs exactly once and refuses ambiguous or missing text", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		const edited = await call("edit_svg", { old_text: 'fill="white"', new_text: 'fill="#fff"' });
		expect(textOf(edited)).toContain('fill="#fff"');
		await expect(call("edit_svg", { old_text: "nope", new_text: "x" })).rejects.toThrow(/not found/);
		await expect(call("edit_svg", { old_text: '"', new_text: "'" })).rejects.toThrow(/appears \d+ times/);
	});
});

describe("render_svg", () => {
	it("returns the render inline as a PNG", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		const result = await call("render_svg");
		expect(result.content).toContainEqual({
			type: "image",
			data: Buffer.from(PNG_BYTES).toString("base64"),
			mimeType: "image/png",
		});
		expect(textOf(result)).toMatch(/Preview render/);
	});

	it("falls back to ImageMagick when rsvg-convert is missing", async () => {
		const { call } = setup();
		fakeRenderer("magick", writesPng);
		await call("write_svg", { source: SVG });
		const result = await call("render_svg");
		expect(result.content.some((c) => c.type === "image")).toBe(true);
	});

	it("publishes the SVG source to save_as, relative to the working directory", async () => {
		const { call, cwd } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		const result = await call("render_svg", { save_as: "lessons/demo/assets/fig.svg" });
		expect(fs.readFileSync(path.join(cwd, "lessons/demo/assets/fig.svg"), "utf8")).toBe(SVG);
		expect(result.details).toMatchObject({ ok: true, published: path.join(cwd, "lessons/demo/assets/fig.svg") });
	});

	it("refuses a save_as that is not an .svg path", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		await expect(call("render_svg", { save_as: "fig.png" })).rejects.toThrow(/must be a \.svg path/);
	});

	it("returns the renderer's error when the SVG does not render", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", fails("XML parse error: line 2 column 1"));
		await call("write_svg", { source: SVG });
		const result = await call("render_svg");
		expect(result.details).toMatchObject({ ok: false });
		expect(textOf(result)).toMatch(/SVG render FAILED[\s\S]*XML parse error: line 2 column 1/);
	});
});

describe("save_as", () => {
	it("refuses a path that climbs out of the working directory", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		await expect(call("render_svg", { save_as: "../escaped/fig.svg" })).rejects.toThrow(/inside the working directory/);
		expect(fs.existsSync(path.join(dir, "escaped"))).toBe(false);
	});

	it("refuses an absolute path outside the working directory", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		const outside = path.join(dir, "elsewhere", "fig.svg");
		await expect(call("render_svg", { save_as: outside })).rejects.toThrow(/inside the working directory/);
		expect(fs.existsSync(outside)).toBe(false);
	});

	it("accepts an absolute path inside the working directory", async () => {
		const { call, cwd } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		const inside = path.join(cwd, "lessons", "fig.svg");
		await call("render_svg", { save_as: inside });
		expect(fs.readFileSync(inside, "utf8")).toBe(SVG);
	});
});

describe("render_svg errors", () => {
	it("says no renderer is installed instead of blaming the SVG", async () => {
		const { call } = setup();
		await call("write_svg", { source: SVG });
		const result = await call("render_svg");
		const text = textOf(result);
		expect(result.details).toMatchObject({ ok: false });
		expect(text).toMatch(/no SVG renderer is installed/i);
		expect(text).toMatch(/rsvg-convert[\s\S]*ImageMagick/);
		expect(text).not.toMatch(/edit_svg/);
	});

	it("reports rsvg-convert's error rather than a fallback's", async () => {
		const { call } = setup();
		fakeRenderer("rsvg-convert", fails("XML parse error: line 2 column 1"));
		fakeRenderer("magick", fails("magick: unable to read image data `diagram.svg' @ RenderRSVGImage"));
		fakeRenderer("convert", fails("WARNING: The convert command is deprecated in IMv7"));
		await call("write_svg", { source: SVG });
		const text = textOf(await call("render_svg"));
		expect(text).toContain("XML parse error: line 2 column 1");
		expect(text).not.toMatch(/RenderRSVGImage|deprecated/);
		expect(text).toMatch(/edit_svg/);
	});

	it("reports the first fallback that ran when rsvg-convert is missing", async () => {
		const { call } = setup();
		fakeRenderer("magick", fails("magick: improper image header"));
		await call("write_svg", { source: SVG });
		expect(textOf(await call("render_svg"))).toContain("magick: improper image header");
	});
});

describe("aborting render_svg", () => {
	it("kills the running renderer and rejects at once", async () => {
		const { call } = setup();
		const pidFile = path.join(dir, "renderer.pid");
		fakeRenderer(
			"rsvg-convert",
			`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
		);
		await call("write_svg", { source: SVG });
		const controller = new AbortController();
		const result = call("render_svg", {}, controller.signal);
		result.catch(() => {});
		const deadline = Date.now() + 3000;
		while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
		controller.abort();

		const settled = await Promise.race([
			result.then(() => "resolved", () => "rejected"),
			new Promise((r) => setTimeout(() => r("hung"), 2000)),
		]);
		expect(settled).toBe("rejected");
		await new Promise((r) => setTimeout(r, 100));
		expect(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0)).toThrow();
	});
});

describe("the work folder", () => {
	it("is removed, renders included, when the session shuts down", async () => {
		const tmp = path.join(dir, "tmp");
		const { call, mock } = setup();
		fakeRenderer("rsvg-convert", rsvgWritesPng);
		await call("write_svg", { source: SVG });
		await call("render_svg");
		expect(fs.readdirSync(tmp)).toHaveLength(1);

		await mock.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, {});
		expect(fs.readdirSync(tmp)).toEqual([]);
	});
});

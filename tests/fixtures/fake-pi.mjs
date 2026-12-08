/**
 * Stand-in for a `pi --mode json -p` child. The task argument (`Task: <json>`)
 * picks the behaviour, so tests drive it without a model or the network:
 *   { "mode": "...", "text": "...", "argvFile": "..." }
 */
import * as fs from "node:fs";

const taskArg = process.argv.at(-1) ?? "";
const spec = JSON.parse(taskArg.replace(/^Task: /, ""));
if (spec.argvFile) fs.writeFileSync(spec.argvFile, JSON.stringify(process.argv.slice(2)));

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const assistant = (text, extra = {}) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: text === undefined ? [] : [{ type: "text", text }],
		usage: { cost: { total: 0.01 } },
		stopReason: "stop",
		...extra,
	},
});
const hang = () => setInterval(() => {}, 1000);

switch (spec.mode) {
	case "ok":
		emit(assistant(spec.text ?? "REPORT"));
		break;
	case "slow":
		setTimeout(() => emit(assistant(spec.text ?? "REPORT")), spec.delayMs ?? 300);
		break;
	case "exit-code":
		emit(assistant("partial"));
		process.stderr.write(spec.stderr ?? "boom\n");
		process.exitCode = spec.code ?? 3;
		break;
	case "error-stop":
		emit(assistant("Let me fetch the sources first."));
		emit(assistant(undefined, { stopReason: "error", errorMessage: "429 rate limited" }));
		break;
	case "length-stop":
		emit(assistant("A long report that was cut", { stopReason: "length" }));
		break;
	case "aborted-stop":
		emit(assistant("Started", { stopReason: "aborted" }));
		break;
	case "retried":
		emit(assistant("first try", { stopReason: "error", errorMessage: "overloaded" }));
		emit(assistant(spec.text ?? "REPORT"));
		break;
	case "self-kill":
		emit(assistant("I'll start by fetching sources..."));
		setTimeout(() => process.kill(process.pid, "SIGKILL"), 50);
		hang();
		break;
	case "ignore-term":
		process.on("SIGTERM", () => {});
		emit(assistant("partial"));
		if (spec.pidFile) fs.writeFileSync(spec.pidFile, String(process.pid));
		hang();
		break;
	case "multibyte": {
		// One long event line, written in two chunks split inside a 3-byte character.
		const line = Buffer.from(`${JSON.stringify(assistant("∂".repeat(40000)))}\n`);
		let cut = 70001;
		while ((line[cut] & 0xc0) !== 0x80) cut++;
		process.stdout.write(line.subarray(0, cut), () => {
			setTimeout(() => process.stdout.write(line.subarray(cut)), 100);
		});
		break;
	}
	default:
		process.stderr.write(`fake-pi: unknown mode ${spec.mode}\n`);
		process.exitCode = 2;
}

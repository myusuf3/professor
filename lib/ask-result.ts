/**
 * The ask_user_question tool's result contract, shared with what reads its
 * results back (the lesson log).
 */

export interface TextAnswer {
	type: "text";
	label: string;
	value: string;
}

export interface OptionAnswer {
	type: "option";
	label: string;
	value: string;
	index: number;
}

export interface OtherAnswer {
	type: "other";
	label: string;
	value: string;
}

export type AskAnswer = TextAnswer | OptionAnswer | OtherAnswer;
export type AskStatus = "answered" | "cancelled" | "unavailable";
export type AskMode = "text" | "single-select" | "multi-select";

export interface AskResultDetails {
	status: AskStatus;
	question: string;
	context?: string;
	mode: AskMode;
	answers: AskAnswer[];
	message?: string;
}

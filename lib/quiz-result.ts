/**
 * The quiz tool's result contract, shared by everything that reads quiz
 * results back: transcript rendering, the lesson log, and lesson state.
 *
 * A question's `id` names the concept it tests (in a lesson, the plan node),
 * so several questions in one quiz may share it. A question's identity within
 * a quiz is its position, which each answer records.
 */

export interface QuizQuestion {
	id: string;
	label: string;
	prompt: string;
	options: string[];
	correctIndices: number[]; // 1-based, sorted; singleton unless multi
	multi: boolean;
	explanation?: string;
}

export interface QuizAnswer {
	id: string;
	/** Position of the answered question in `questions`; absent from results stored before it was recorded. */
	questionIndex?: number;
	selectedIndices: number[]; // 1-based, sorted; empty when idk
	correct: boolean;
	idk: boolean;
	note?: string;
}

export interface QuizResult {
	questions: QuizQuestion[];
	answers: QuizAnswer[];
	cancelled: boolean;
}

export function questionForAnswer(result: Pick<QuizResult, "questions">, answer: QuizAnswer): QuizQuestion | undefined {
	if (answer.questionIndex !== undefined) return result.questions[answer.questionIndex];
	return result.questions.find((q) => q.id === answer.id);
}

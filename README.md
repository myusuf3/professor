# professor

AI-optimized learning for [pi](https://github.com/earendil-works/pi): a
private teacher with exactly one student — you.

The system runs a **probe → plan → teach** loop:

1. **Probe** — maps the exact edge of your understanding with graded
   multiple-choice quizzes (binary-searching each prerequisite strand).
2. **Plan** — reasons out a dependency path from your edge to the goal,
   fact-checks its own claims with researcher subagents, and commits to the
   path as a mermaid DAG.
3. **Teach** — one reasoning step per turn, a comprehension quiz after every
   step, and SVG diagrams that a subagent draws and *visually verifies*
   before you see them. Wrong answers get re-derived from a different angle,
   never repeated louder.

Everything is mirrored into a plain markdown lesson log with raw LaTeX
(renders in VS Code preview, GitHub, or any KaTeX-aware viewer); pi renders
the same math as Unicode in the terminal (`x² + y² = r²`, `∇ × E⃗`).

## Install

```bash
pi install /path/to/professor      # or: pi install git:github.com/you/professor
```

Try without installing:

```bash
pi -e /path/to/professor
```

### Requirements

Diagrams need an SVG renderer on `PATH`: `rsvg-convert` (librsvg,
e.g. `brew install librsvg` or `apt install librsvg2-bin`) or ImageMagick
(`magick` or `convert`). Without one, the svg-artist reports that it cannot
render instead of drawing blind. It also needs a model that accepts images,
since it has to look at every render.

## Use

```
/teach differential forms
```

Or just ask to learn something — the `teach` skill triggers on its own.
`/log <path>` inspects or overrides the lesson log file; `/log off` unlinks it.

Progress is durable: every lesson owns a folder — `lessons/<topic>/` with
`lesson.md`, machine-readable `state.json` (goal, concept DAG, per-node
verification status, quiz history), and its `assets/` — and legacy
flat-layout lessons are migrated into folders automatically when
encountered. A fresh session — even a different agent — picks up exactly
where the last one stopped:

```
/lesson              # resume the most recent active lesson
/lesson <topic>      # resume a specific one
/lessons             # list all lessons with progress
/gap <thing>         # flag something you don't know — the lesson commits to covering it
```

## Pieces

| Path | What |
|---|---|
| `extensions/quiz.ts` | `quiz` tool — interactive graded multiple choice. Digits or ↑↓/Enter to answer, `n` to attach a reasoning note, always an "I don't know" option (IDK is signal, not failure). Grading happens in-tool against the declared `correctAnswer` (matched by value, not index; options shuffle before display), `multiSelect` questions grade as an exact set, and a results screen is shown to the learner before control returns to the model. |
| `extensions/ask-user-question.ts` | `ask_user_question` tool — ungraded structured input (single/multi-select with an always-present "Other", or free text) for goals, preferences, and decisions. |
| `extensions/mdlog.ts` | `lesson_log` tool + `/log` command. Session content, quiz results and `ask_user_question` answers append to the linked markdown file. |
| `extensions/lesson-state.ts` | `lesson_state` tool + `/lessons` and `/gap` commands — durable progress: plan DAG, per-node verification, and learner-flagged gaps in `lessons/<topic>/state.json`, auto-updated from quiz results (question id = node id; several questions may share a node, which is verified once all of them are correct and reopened by any miss). What `/lesson` reads. |
| `extensions/delegate.ts` | `delegate` tool — runs subagents as isolated child `pi` processes (parallel-capable). |
| `agents/researcher.md` | Adversarial fact-checker for claims in the lesson plan. |
| `agents/svg-artist.md` | Draws instructional SVGs with a dedicated authoring loop (`write_svg`/`edit_svg`/`render_svg` in `lib/visual-tools/`): every render comes back as an inline PNG the agent must look at, and publishing ships the SVG source. Returns `RESULT: NONE` rather than a wrong picture. Needs an SVG renderer and an image-capable model (see Requirements). |
| `skills/teach/SKILL.md` | The pedagogy: the probe → plan → teach protocol itself. Edit this to install your own learning philosophy. |
| `prompts/teach.md` | `/teach <topic>` entry point. |
| `prompts/lesson.md` | `/lesson [topic]` — continue an in-progress lesson in a fresh session (pi keeps bare `/resume` for its session picker). |

## Development

```bash
pnpm install       # dev types only; pi loads TypeScript directly via jiti
pnpm run typecheck
```

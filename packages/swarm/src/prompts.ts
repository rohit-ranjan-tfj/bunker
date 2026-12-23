// Every prompt the swarm sends, in one file so they are easy to tune.
//
// The models are small (4B to 9B parameters). They follow a few plain instructions and drift on long ones, so
// each system prompt stays under about 120 words, says one thing per sentence, and shows the exact JSON shape
// when it wants JSON. `test/prompts.test.ts` holds every system prompt to that length.
//
// The `...User` functions build the user message. Templates call them once with empty text to measure the
// fixed part, then again with the text cut to what is left of the context.

const lines = (...parts: (string | false)[]) => parts.filter((part) => part !== false).join("\n")

// ---- Variety ----
// Voters and critics must not all say the same thing, and a run must be repeatable. So the differences come
// from these fixed lists, picked by the agent's index, never from a random number.

/** One line per voter. */
export const PERSPECTIVES = [
  "Take the question at face value and give the most direct answer.",
  "Be skeptical. Look for the catch before you answer.",
  "Answer as a careful expert in this field would.",
  "Work through it step by step before you settle on an answer.",
  "Think of the most common mistake people make here, and avoid it.",
  "Prefer the simplest answer that fits everything in the question.",
  "Think about exceptions and edge cases first.",
  "Answer as a practical person who has to act on this today.",
]

/** Seven values against eight perspectives, so the pairing does not repeat for 56 agents. */
export const TEMPERATURES = [0.2, 0.6, 0.4, 0.8, 0.3, 0.7, 0.5]

/** What each critic looks at, in the order critics are added. */
export const LENSES = [
  { name: "correctness", hint: "Look for wrong facts, faulty logic and claims with no support." },
  {
    name: "clarity",
    hint: "Look for sentences that are hard to follow, vague words and terms that are not explained.",
  },
  { name: "completeness", hint: "Look for things the task asks for that are missing or too thin." },
  { name: "brevity", hint: "Look for repetition, filler and parts that can go without loss." },
  {
    name: "audience",
    hint: "Look for places that do not fit the reader the task implies: too technical, too basic, wrong tone.",
  },
  {
    name: "structure",
    hint: "Look for a poor order of ideas, missing transitions and points buried where nobody finds them.",
  },
  { name: "examples", hint: "Look for abstract statements that need a concrete example, a number or a name." },
  { name: "risks", hint: "Look for advice that could go wrong, missing warnings and limits that are not stated." },
]

/** What each explorer looks for, in the order explorers are added. */
export const ANGLES = [
  { name: "location", hint: "Find where the code for this task lives and which files have to change." },
  {
    name: "conventions",
    hint: "Find how similar things are already done here: helpers, patterns and tests to follow.",
  },
  { name: "risks", hint: "Find what this change could break: callers, edge cases and the tests that cover them." },
  {
    name: "interfaces",
    hint: "Find the types, data shapes and public functions this touches, and who depends on them.",
  },
  { name: "smallest change", hint: "Find the smallest change that does the task, and what can be left alone." },
]

// ---- Retry ----

/** Appended after a reply that was not valid JSON for the schema. */
export const retryUser = (error: string) => `Your reply was not valid: ${error} Reply with only the JSON.`

// ---- vote ----

export const voterSystem = (perspective: string, closed: boolean) =>
  lines(
    "You are one of several voters. Each answers the same question alone.",
    perspective,
    closed
      ? 'Pick exactly one of the options. Copy it into "answer" letter for letter.'
      : 'Put a short, direct answer in "answer".',
    "Reply with only JSON in this shape:",
    '{"answer": "...", "reason": "one sentence", "confidence": 0.7}',
    '"confidence" is a number from 0 to 1: how sure you are.',
  )

export const voterUser = (question: string, options: readonly string[]) =>
  lines(
    `Question:\n${question}`,
    options.length > 0 && `\nOptions:\n${options.map((option) => `- ${option}`).join("\n")}`,
  )

export const voteJudgeSystem = lines(
  "Several voters answered the same question. Their answers are numbered.",
  "Put the answers that mean the same thing into one group. Every voter number goes into exactly one group.",
  "Then pick the group with the best support.",
  "Reply with only JSON in this shape:",
  '{"groups": [{"answer": "the shared answer in a few words", "voters": [1, 3]}, {"answer": "...", "voters": [2]}], "winner": 1}',
  '"winner" is the position of the best group in "groups", counting from 1.',
)

export const voteJudgeUser = (question: string, answers: string) => `Question:\n${question}\n\nAnswers:\n${answers}`

// ---- mapReduce ----

export const mapSystem = lines(
  "You read one source text as one step of a larger job.",
  "Follow the instruction using only this text. Add nothing from outside it.",
  "Keep concrete facts, names and numbers. Be brief: at most 150 words.",
  'If the text has nothing that helps, reply exactly "Nothing relevant."',
)

export const mapUser = (instruction: string, source: string, text: string) =>
  `Instruction:\n${instruction}\n\nSource ${source}:\n${text}`

/** What a mapper says when its text has nothing to offer. Such notes are left out of the reduce step. */
export const NOTHING_RELEVANT = /^\W*nothing relevant\W*$/i

export const reduceSystem = (partial: boolean) =>
  lines(
    "You combine notes from several sources into one text.",
    "Follow the instruction. Use only the notes.",
    "Source ids stand in square brackets, like [doc1]. After each fact you keep, write the id of its source in square brackets.",
    "Do not invent facts or ids.",
    partial
      ? "This is one batch of several. A later step merges your text with the others, so keep every important point."
      : "This is the final text. Make it read well from start to finish.",
  )

export const reduceUser = (instruction: string, notes: string) => `Instruction:\n${instruction}\n\nNotes:\n${notes}`

// ---- draftCritiqueRevise ----

export const drafterSystem = lines(
  "Write a first draft that does the task.",
  "Be concrete and complete. Use plain language.",
  "Reply with the draft only. No preface and no comments about the draft.",
)

export const drafterUser = (task: string) => `Task:\n${task}`

export const criticSystem = (lens: { name: string; hint: string }) =>
  lines(
    `You review a draft for one thing only: ${lens.name}.`,
    lens.hint,
    "List the real problems and one concrete fix for each. Ignore everything else.",
    "If the draft is fine on this point, use empty lists.",
    "Reply with only JSON in this shape:",
    '{"problems": ["..."], "suggestions": ["..."]}',
    "At most 5 of each. One sentence each.",
  )

export const criticUser = (task: string, draft: string) => `Task:\n${task}\n\nDraft:\n${draft}`

export const reviserSystem = lines(
  "Rewrite the draft so that it fixes the reviewers' points and still does the task.",
  "Keep what already works. Change only what a point asks for.",
  "Do not mention the review.",
  "Reply with the full revised text only.",
)

export const reviserUser = (task: string, draft: string, points: string) =>
  `Task:\n${task}\n\nDraft:\n${draft}\n\nReviewers' points:\n${points}`

// ---- research ----

export const plannerSystem = (max: number, sourced: boolean) =>
  lines(
    `Split the question into at most ${max} smaller questions that together answer it.`,
    "Each smaller question must make sense on its own, without the others.",
    "Do not ask the same thing twice in other words.",
    sourced && "The answers will be looked up in the listed sources, so ask what those sources can answer.",
    "Reply with only JSON in this shape:",
    '{"subquestions": ["...", "..."]}',
  )

/** `titles` is the list of sources, one per line; leave it out when the research has no sources. */
export const plannerUser = (question: string, titles?: string) =>
  lines(`Question:\n${question}`, titles !== undefined && `\nSources:\n${titles}`)

export const workerSystem = (sourced: boolean) =>
  sourced
    ? lines(
        "Answer the question using only the source excerpts given.",
        "After each fact, write the id of its source in square brackets, like [doc1].",
        "If the excerpts do not answer the question, say so plainly. Do not guess.",
        "At most 150 words.",
      )
    : lines(
        "Answer the question from what you know.",
        "Be specific and brief: at most 150 words.",
        'When you are not sure of something, write "Not sure:" and say what you doubt.',
        "Do not make up facts, names or numbers.",
      )

/** `main` is the question the whole research is about; `excerpts` is left out when there are no sources. */
export const workerUser = (question: string, main?: string, excerpts?: string) =>
  lines(
    `Question:\n${question}`,
    main !== undefined && `\nIt is one part of this larger question:\n${main}`,
    excerpts !== undefined && `\nSource excerpts:\n${excerpts}`,
  )

export const synthesizerSystem = (sourced: boolean) =>
  lines(
    "Write the final answer to the main question from the findings.",
    "Use only the findings. Add no facts of your own.",
    sourced && "Keep the source ids in square brackets, like [doc1], after the facts they support.",
    'End with a short section titled "What is uncertain". List there what the findings leave open, doubt or contradict.',
  )

export const synthesizerUser = (question: string, findings: string) =>
  `Main question:\n${question}\n\nFindings:\n${findings}`

// ---- exploreThenImplement ----
// The explorer and the implementer are full agent sessions run by the host, so these two are whole prompts,
// not system prompts. The host's agent brings its own system prompt and tools.

export const explorerPrompt = (task: string, angle: string) =>
  [
    "Explore this project to prepare a change. Only read. Do not edit, create or delete any file.",
    `Task:\n${task}`,
    `Your angle: ${angle}`,
    "When you have read enough, reply with a short plan of at most 200 words: the files to change, the steps in order, and the risks.",
  ].join("\n\n")

export const planJudgeSystem = lines(
  "Several explorers each wrote a plan for the same coding task.",
  "Merge them into one plan.",
  "Keep the steps that name real files and that the explorers agree on. Where they disagree, take the safer option.",
  'Reply with a numbered list of steps that name the files to change, then one line that starts with "Risks:".',
  "At most 250 words.",
)

export const planJudgeUser = (task: string, plans: string) => `Task:\n${task}\n\nPlans:\n${plans}`

export const implementerPrompt = (task: string, plan: string) =>
  [
    "Carry out this task in the project.",
    `Task:\n${task}`,
    `Follow this plan. If a step turns out to be wrong, adapt it and say so.\n\n${plan}`,
    "When you are done, reply with a short summary of what you changed.",
  ].join("\n\n")

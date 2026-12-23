// mapReduce: one small call per source text, then the notes are merged until one text is left.
//
// Nothing here assumes the sources fit the model. A source larger than one call is split into parts and every
// part is mapped. The notes are then merged in batches that fit, and the merged texts merged again, as many
// levels as it takes. Each note carries its source id as `[id]`, so the final text can cite where a fact is from.

import { estimateTokens, pack, promptBudget, replyTokens, splitText, truncateMiddle } from "../budget"
import { defineTemplate } from "../define"
import type { Context, SourceDocument } from "../define"
import { mapSystem, mapUser, NOTHING_RELEVANT, reduceSystem, reduceUser } from "../prompts"
import { SwarmError } from "../types"

export type MapReduceInput = { items: SourceDocument[]; map: string; reduce: string }

const MAP_TOKENS = 400
const REDUCE_TOKENS = 800
/** Share of the mappers that must answer. Below it too much of the material is missing to summarise it. */
const MAP_QUORUM = 0.8

export const mapReduce = defineTemplate<MapReduceInput>({
  name: "mapReduce",
  title: "Map and reduce",
  description: "Processes many texts one by one, then merges the notes into a single text that cites its sources.",
  fields: [
    {
      name: "items",
      label: "Texts",
      type: "documents",
      required: true,
      help: "Each needs an id, which the final text uses for citations like [id].",
    },
    {
      name: "map",
      label: "For each text",
      type: "longtext",
      required: true,
      help: "What to do with one text, e.g. list the decisions it records.",
    },
    {
      name: "reduce",
      label: "Then combine",
      type: "longtext",
      required: true,
      help: "How to merge the notes, e.g. write one summary of all decisions.",
    },
  ],

  shape(input, contextTokens) {
    const mapTokens = replyTokens(MAP_TOKENS, contextTokens)
    const reduceTokens = replyTokens(REDUCE_TOKENS, contextTokens)
    const room = (maxTokens: number, fixed: string) =>
      Math.max(64, promptBudget(contextTokens, maxTokens) - estimateTokens(fixed))
    const mapRoom = room(mapTokens, mapSystem + mapUser(input.map, "[id] (part 9 of 9)", ""))
    const reduceRoom = room(reduceTokens, reduceSystem(true) + reduceUser(input.reduce, ""))
    const parts = input.items.reduce(
      (sum, item) => sum + Math.max(1, Math.ceil(estimateTokens(item.text) / mapRoom)),
      0,
    )
    // One reduce call holds as many texts as fit, and never fewer than two, as in the run itself.
    const levels = (count: number, size: number): number[] => {
      const batches = Math.ceil(count / Math.max(2, Math.floor(reduceRoom / size)))
      return batches <= 1 ? [1] : [batches, ...levels(batches, reduceTokens / 2)]
    }
    // The replies are not written yet, so their size is a guess: half of what they are allowed.
    return [parts, ...levels(parts, mapTokens / 2)]
  },

  async run(ctx) {
    const items = ctx.input.items.filter((item) => item.text.trim() !== "")
    if (items.length === 0) throw new SwarmError("Every text is empty, so there is nothing to map.", "invalid_input")
    ctx.stages(["map", "reduce 1"])

    const maxTokens = ctx.replyTokens(MAP_TOKENS)
    const instruction = instructionFor(ctx, ctx.input.map, maxTokens, mapSystem)
    const parts = items.flatMap((item) => {
      const source = (part: number, of: number) =>
        `[${item.id}]${item.title ? ` ${item.title.replace(/\s+/g, " ").slice(0, 80)}` : ""}${of > 1 ? ` (part ${part} of ${of})` : ""}`
      // Sized with the longest label a part can get, so every part fits with its real one.
      const pieces = splitText(item.text, ctx.room(maxTokens, mapSystem + mapUser(instruction, source(999, 999), "")))
      return pieces.map((text, index) => ({
        id: item.id,
        role: `map: ${item.id}${pieces.length > 1 ? ` (${index + 1}/${pieces.length})` : ""}`,
        user: mapUser(instruction, source(index + 1, pieces.length), text),
      }))
    })

    const mapped = await ctx.parallel(parts, (part) =>
      ctx.agent("map", part.role, { system: mapSystem, user: part.user, maxTokens, temperature: 0.2, label: "map" }),
    )
    ctx.quorum("map", mapped, Math.ceil(parts.length * MAP_QUORUM))
    const notes = mapped.flatMap((result, index) =>
      result.ok ? [{ id: parts[index].id, text: result.text.trim() }] : [],
    )
    const useful = notes.filter((note) => !NOTHING_RELEVANT.test(note.text))
    const reduced = await reduce(
      ctx,
      // When no mapper found anything, the reducer still gets the notes, so that it can say so.
      (useful.length > 0 ? useful : notes).map((note) => `[${note.id}] ${note.text}`),
      1,
    )

    const ids = [...new Set(items.map((item) => item.id))]
    return {
      text: reduced.text,
      data: {
        sources: ids,
        cited: ids.filter((id) => reduced.text.includes(`[${id}]`)),
        parts: parts.length,
        mapped: notes.length,
        reduceLevels: reduced.levels,
      },
    }
  },
})

/**
 * The user's instruction, cut to a quarter of the prompt. Instructions are short in practice; the cap only
 * stops a pasted page from crowding out the text the call is about.
 */
function instructionFor(ctx: Context<MapReduceInput>, instruction: string, maxTokens: number, system: string) {
  return truncateMiddle(instruction.trim(), Math.floor(ctx.room(maxTokens, system) / 4))
}

/** Merges `texts` in batches that fit one call, then merges the results, until one text is left. */
async function reduce(
  ctx: Context<MapReduceInput>,
  texts: string[],
  level: number,
): Promise<{ text: string; levels: number }> {
  const maxTokens = ctx.replyTokens(REDUCE_TOKENS)
  const instruction = instructionFor(ctx, ctx.input.reduce, maxTokens, reduceSystem(true))
  const room = ctx.room(maxTokens, reduceSystem(true) + reduceUser(instruction, ""))
  // No text may take more than half a batch. Every batch then holds at least two, so each level at least
  // halves the count and the loop ends.
  const batches = pack(
    texts.map((text) => truncateMiddle(text, Math.floor(room / 2) - 1)),
    room,
  )
  const stage = `reduce ${level}`
  const outputs = await ctx.parallel(batches, (batch, index) =>
    ctx.agent(stage, batches.length === 1 ? "reducer" : `reducer ${index + 1}`, {
      system: reduceSystem(batches.length > 1),
      user: reduceUser(instruction, batch.join("\n\n")),
      maxTokens,
      temperature: 0.3,
      label: "reduce",
    }),
  )
  // A missing batch would silently drop its sources from the result, so every reducer has to answer.
  const merged = ctx.quorum(stage, outputs, batches.length).map((output) => output.text.trim())
  if (merged.length === 1) return { text: merged[0], levels: level }
  return reduce(ctx, merged, level + 1)
}

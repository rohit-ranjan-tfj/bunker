import type { Template } from "../define"
import { draftCritiqueRevise } from "./draft-critique-revise"
import { exploreThenImplement } from "./explore-then-implement"
import { mapReduce } from "./map-reduce"
import { research } from "./research"
import { vote } from "./vote"

/** The built-in templates, in the order a UI should offer them. */
export const templates: readonly Template[] = [vote, mapReduce, draftCritiqueRevise, research, exploreThenImplement]

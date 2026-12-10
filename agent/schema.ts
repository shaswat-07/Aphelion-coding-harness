
import * as z from "zod"
import { REASONING_EFFORT } from "./model.js"
import type { CallGraphs } from "../indexer/types.js"

export const contextSchema= z.object({
    rootcwd: z.string(),
    toolsUsed: z.array(z.string()),
    filesRead: z.array(z.string()),
    filesModified: z.array(z.string()),
    filesCreated: z.array(z.string()),
    filesDeleted: z.array(z.string()),
    toolHistory: z.record(z.string(),z.array(z.string())),
    REASONING_EFFORT: z.enum(["low", "medium", "high"]).default(REASONING_EFFORT),
    netTokensUsed: z.number(),
    abortController: z.instanceof(AbortController),
    callGraphs: z.custom<CallGraphs>().optional(),
    callGraphStale: z.boolean().optional(),
    repoMaps: z.custom<Record<string, string>>().optional(),
    userPrompt: z.string().optional(),
    symbolReadCount: z.number().optional(),
    readSymbolIds: z.custom<Set<string>>().optional(),
})

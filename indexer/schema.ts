import { z } from 'zod/v4'

export const fileOutlineSchema = z.object({
    paths: z.array(z.string().min(1).describe('File or folder path relative to the workspace root, e.g. "src/agent.ts" or "src/tools". A folder returns the outline of every indexed file inside it'))
        .min(1)
        .max(20)
        .describe('Every file/folder you want outlined, all in this ONE call'),
})

const symbolRef = z.string().min(1).describe(
    'A function or type. Best: the exact id from an outline/relation result, "path/to/file.ts:name" ' +
    '(nested functions are "outer$inner"). A bare name like "buildCallGraph" also works and returns every match'
)

export const symbolRelationSchema = z.object({
    symbols: z.array(symbolRef).min(1).max(10).describe('Every symbol you want relations for, all in this ONE call'),
    depth: z.number().int().min(1).max(3).default(1)
        .describe('Levels of callers/callees. Capped at 1 (direct only): lookups are one hop'),
})

export const readSymbolSchema = z.object({
    symbols: z.array(symbolRef).min(1).max(10).describe('Every function/type whose source you need, all in this ONE call'),
})

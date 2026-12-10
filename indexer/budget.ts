
import { createMiddleware, ToolMessage } from 'langchain'
import type { AgentContext } from '../agent/types.js'

export const SYMBOL_LOOKUP_CAP = 5
const LOOKUP_TOOLS = new Set(['read_symbol', 'get_symbol_relation'])

export const budgetReachedMessage = (cap: number) =>
    `Exploration budget reached (${cap}/${cap} symbol lookups). You now have the core architecture: ` +
    `implement any remaining leaf helpers directly in TypeScript.`

export const symbolBudgetMiddleware = (cap = SYMBOL_LOOKUP_CAP) => createMiddleware({
    name: 'SymbolBudgetMiddleware',

    wrapModelCall: async (request, handler) => {
        const ctx = request.runtime.context as AgentContext | undefined
        if (!ctx) return handler(request)
        const used = ctx.symbolReadCount ?? 0
        const visible = request.tools.some((t) => LOOKUP_TOOLS.has((t as { name?: string }).name ?? ''))
        if (!visible) return handler(request)
        if (used >= cap) {
            return handler({
                ...request,
                tools: request.tools.filter((t) => !LOOKUP_TOOLS.has((t as { name?: string }).name ?? '')),
                systemMessage: request.systemMessage.concat(`\n\n${budgetReachedMessage(cap)}`),
            })
        }
        return handler({
            ...request,
            systemMessage: request.systemMessage.concat(
                `\n\nSymbol lookup budget: ${cap - used}/${cap} read_symbol / get_symbol_relation calls left (one hop each). ` +
                `Batch every id you need into one call; anything past the budget you implement yourself.`),
        })
    },

    wrapToolCall: async (request, handler) => {
        const { name, id, args } = request.toolCall
        const ctx = request.runtime.context as AgentContext | undefined
        if (!LOOKUP_TOOLS.has(name) || !ctx) return handler(request)

        const used = ctx.symbolReadCount ?? 0
        if (used >= cap) {
            return new ToolMessage({ tool_call_id: id ?? '', name, status: 'error', content: budgetReachedMessage(cap) })
        }
        const seen = ctx.readSymbolIds ?? (ctx.readSymbolIds = new Set())
        const asked: string[] = Array.isArray(args?.symbols) ? args.symbols.map(String) : []
        const key = (s: string) => `${name}:${s}`
        if (asked.length && asked.every((s) => seen.has(key(s)))) {
            return new ToolMessage({
                tool_call_id: id ?? '', name,
                content: `Already looked up this task: ${asked.join(', ')}. Use the earlier result above (not counted against the budget).`,
            })
        }
        ctx.symbolReadCount = used + 1
        for (const s of asked) seen.add(key(s))
        console.log(`[budget] ${name} lookup ${ctx.symbolReadCount}/${cap}: ${asked.join(', ')}`)
        return handler(request)
    },
})

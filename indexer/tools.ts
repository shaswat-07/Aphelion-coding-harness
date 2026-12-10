


import { tool } from 'langchain'
import fs from 'node:fs'
import path from 'node:path'
import type { Runtime } from '../tools/types.js'
import type { AgentContext } from '../agent/types.js'
import type { CallGraphIndex, Symbols, TypeDef } from './types.js'
import { fileOutlineSchema, symbolRelationSchema, readSymbolSchema } from './schema.js'
import { GET_FILE_OUTLINE_DESCRIPTION, GET_SYMBOL_RELATION_DESCRIPTION, READ_SYMBOL_DESCRIPTION } from './prompts.js'
import { resolveWorkspacePath } from '../tools/fileHelpers.js'
import { errorMessage } from '../tools/output.js'
import { hasCallGraph } from './callGraph.js'

export const CALL_GRAPH_TOOL_NAMES = new Set(['get_file_outline', 'get_symbol_relation', 'read_symbol'])

const NO_GRAPH = 'No code index exists yet (nothing was cloned, or the clone has too few source files). Use search_user_file, grep_search and read_user_file instead.'


const MAX_MATCHES = 25
const MAX_OUTLINE_FILES = 300
export const MAX_LOOKUP_HOPS = 1


export const OUTLINE_TOKEN_BUDGET = 3000
const OUTLINE_MAX_CHARS = Math.floor(OUTLINE_TOKEN_BUDGET * 3.5)

function capOutline(text: string): string {
    if (text.length <= OUTLINE_MAX_CHARS) return text
    const firstLine = (b: string) => b.split('\n')[0]!
    const blocks = text.split('\n\n')
    const kept: string[] = []
    let left: string[] = []
    let size = 0
    for (const block of blocks) {
        if (!left.length && size + block.length + 2 <= OUTLINE_MAX_CHARS - 800) { kept.push(block); size += block.length + 2 }
        else left.push(firstLine(block))
    }
    let head = kept.join('\n\n')

    if (!kept.length) {
        let cut = ''
        for (const line of blocks[0]!.split('\n')) { if (cut.length + line.length + 1 > OUTLINE_MAX_CHARS - 800) break; cut += `${line}\n` }
        head = `${cut}[cut at the ~${OUTLINE_TOKEN_BUDGET}-token budget: ask for a narrower folder/file, or read_symbol the members you need]`
        left = blocks.slice(1).map(firstLine)
    }
    const render = () => head + (left.length
        ? `\n\n[~${OUTLINE_TOKEN_BUDGET}-token outline budget reached. Not outlined (${left.length}): ` +
          `${left.slice(0, 40).join(', ')}${left.length > 40 ? `, ...and ${left.length - 40} more` : ''}. Ask for only the ones you need in a separate call.]`
        : '')

    while (kept.length > 1 && render().length > OUTLINE_MAX_CHARS) { left.unshift(firstLine(kept.pop()!)); head = kept.join('\n\n') }
    const out = render()
    return out.length > OUTLINE_MAX_CHARS ? `${out.slice(0, OUTLINE_MAX_CHARS - 1)}…` : out
}
const MAX_RELATION_LINES = 400

type Match =
    | { kind: 'function'; graph: CallGraphIndex; sym: Symbols }
    | { kind: 'type'; graph: CallGraphIndex; sym: TypeDef }

const graphsOf = (ctx: AgentContext): CallGraphIndex[] => Object.values(ctx.callGraphs ?? {})

const toGraphPath = (ctx: AgentContext, p: string) =>
    path.relative(ctx.rootcwd, resolveWorkspacePath(p, ctx)).split(path.sep).join('/')

const fileOfId = (id: string) => id.slice(0, id.lastIndexOf(':'))
const lines = (s: { startLine: number; endLine: number }) => `(${s.startLine}-${s.endLine})`

function findSymbols(ctx: AgentContext, ref: string): Match[] {
    const matches: Match[] = []
    const colon = ref.lastIndexOf(':')
    let file: string | undefined
    let name = ref.trim()
    if (colon > 0) {
        try { file = toGraphPath(ctx, ref.slice(0, colon)) } catch { return [] }
        name = ref.slice(colon + 1).trim()
    }
    const nameMatches = (key: string) => key === name || key.endsWith(`$${name}`)


    const fileMatches = (f: string) => !file || f === file || f.endsWith(`/${file}`)

    for (const graph of graphsOf(ctx)) {
        if (file) {
            const fn = graph.symbolTable.get(`${file}:${name}`)
            const type = graph.typeTable.get(`${file}:${name}`)
            if (fn) matches.push({ kind: 'function', graph, sym: fn })
            if (type) matches.push({ kind: 'type', graph, sym: type })
            if (fn || type) continue
        }
        for (const sym of graph.symbolTable.values()) {
            if (fileMatches(sym.filePath) && nameMatches(sym.name)) matches.push({ kind: 'function', graph, sym })
        }
        for (const type of graph.typeTable.values()) {
            if (fileMatches(fileOfId(type.id)) && type.id.endsWith(`:${name}`)) matches.push({ kind: 'type', graph, sym: type })
        }
    }
    return matches
}


const tooManyMatches = (ref: string, matches: Match[]) =>
    `"${ref}" matches ${matches.length} symbols. Ask again with exact ids:\n${matches.map((m) => `- ${m.sym.id} ${lines(m.sym)}`).join('\n')}`

const notFound = (ref: string) =>
    `"${ref}": no indexed function or type with this name. Check the name with get_file_outline (methods are "Class$method"), or use grep_search.`


export const getFileOutlineTool = tool(
    async ({ paths }, config: Runtime) => {
        const ctx = config.context
        if (!hasCallGraph(ctx)) return NO_GRAPH
        const out = paths.map((p) => {
            try {
                const target = toGraphPath(ctx, p)
                for (const graph of graphsOf(ctx)) {
                    const exact = graph.outLinesByFile.get(target)
                    if (exact) return `${target}\n${exact}`
                }

                const prefix = target === '' ? '' : `${target}/`
                const inside = graphsOf(ctx).flatMap((g) => [...g.outLinesByFile.entries()])
                    .filter(([file]) => file.startsWith(prefix))
                if (!inside.length) return `"${p}": not in the code index (unsupported language, ignored folder, or outside the indexed clone). Use read_user_file for it.`
                if (inside.length > MAX_OUTLINE_FILES) {

                    const sub = new Map<string, number>()
                    for (const [file] of inside) {
                        const next = file.slice(prefix.length).split('/')
                        const key = next.length > 1 ? `${prefix}${next[0]}/` : `${prefix}${next[0]}`
                        sub.set(key, (sub.get(key) ?? 0) + 1)
                    }

                    const entries = [...sub.entries()]
                    return `"${p}" has ${inside.length} indexed files, too many for one outline. Outline a few of these instead (several in ONE call is fine):\n` +
                        entries.slice(0, 60).map(([k, n]) => `- ${k} (${n} files)`).join('\n') +
                        (entries.length > 60 ? `\n...and ${entries.length - 60} more: use search_user_file with a fileName to find a specific one` : '')
                }
                return inside.map(([file, outline]) => `${file}\n${outline}`).join('\n\n')
            } catch (err) {
                return `Error outlining ${p}: ${errorMessage(err)}`
            }
        })
        return capOutline(out.join('\n\n'))
    },
    {
        name: 'get_file_outline',
        description: GET_FILE_OUTLINE_DESCRIPTION,
        schema: fileOutlineSchema,
    }
)


export const getSymbolRelationTool = tool(
    async ({ symbols, depth: asked }, config: Runtime) => {
        const ctx = config.context
        if (!hasCallGraph(ctx)) return NO_GRAPH

        const depth = Math.min(asked, MAX_LOOKUP_HOPS)


        const tree = (graph: CallGraphIndex, edges: Map<string, Set<string>>, id: string, level: number, seen: Set<string>, out: string[]) => {
            if (level > depth || out.length >= MAX_RELATION_LINES) return
            for (const next of edges.get(id) ?? []) {
                if (out.length >= MAX_RELATION_LINES) { out.push(`    ...(tree stops at ${MAX_RELATION_LINES} lines: ask with a lower depth or for a deeper symbol directly)`); return }
                const sym = graph.symbolTable.get(next)
                const repeat = seen.has(next)
                out.push(`${'  '.repeat(level + 1)}- ${next} ${sym ? lines(sym) : ''}${repeat ? ' (already listed)' : ''}`)
                if (repeat) continue
                seen.add(next)
                tree(graph, edges, next, level + 1, seen, out)
            }
        }

        const out = symbols.map((ref) => {
            const matches = findSymbols(ctx, ref)
            if (!matches.length) return notFound(ref)
            if (matches.length > MAX_MATCHES) return tooManyMatches(ref, matches)
            return matches.map((m) => {
                if (m.kind === 'type') {
                    const usedBy = [...(m.graph.typeUsedByMap.get(m.sym.id) ?? [])]
                    return `${m.sym.kind} ${m.sym.id} ${lines(m.sym)}\n` +
                        `  imported by (${usedBy.length}): ${usedBy.length ? usedBy.join(', ') : 'none (only used in its own file, or not imported anywhere)'}`
                }
                const callers: string[] = []
                const callees: string[] = []
                tree(m.graph, m.graph.callersMap, m.sym.id, 1, new Set([m.sym.id]), callers)
                tree(m.graph, m.graph.calleesMap, m.sym.id, 1, new Set([m.sym.id]), callees)
                return `function ${m.sym.id} ${lines(m.sym)}\n  signature: ${m.sym.signature}\n` +
                    `  called by:${callers.length ? `\n${callers.join('\n')}` : ' nobody in the index (entry point, exported API, or called dynamically)'}\n` +
                    `  calls:${callees.length ? `\n${callees.join('\n')}` : ' no indexed functions (only library/builtin calls)'}`
            }).join('\n\n')
        })
        return out.join('\n\n')
    },
    {
        name: 'get_symbol_relation',
        description: GET_SYMBOL_RELATION_DESCRIPTION,
        schema: symbolRelationSchema,
    }
)


export const readSymbolTool = tool(
    async ({ symbols }, config: Runtime) => {
        const ctx = config.context
        if (!hasCallGraph(ctx)) return NO_GRAPH
        const fileCache = new Map<string, string[]>()

        const out = symbols.map((ref) => {
            const matches = findSymbols(ctx, ref)
            if (!matches.length) return notFound(ref)
            if (matches.length > MAX_MATCHES) return tooManyMatches(ref, matches)
            return matches.map((m) => {
                const file = m.kind === 'function' ? m.sym.filePath : fileOfId(m.sym.id)
                try {
                    const fullPath = resolveWorkspacePath(file, ctx)
                    if (!fileCache.has(fullPath)) fileCache.set(fullPath, fs.readFileSync(fullPath, 'utf8').split('\n'))
                    const fileLines = fileCache.get(fullPath)!
                    const end = m.sym.endLine
                    const body = fileLines.slice(m.sym.startLine - 1, end)
                        .map((line, i) => `${m.sym.startLine + i} | ${line}`).join('\n')

                    if ('partialReads' in ctx) {
                        const range = `${m.sym.startLine}-${end}`
                        ctx.partialReads[fullPath] = ctx.partialReads[fullPath] ? `${ctx.partialReads[fullPath]},${range}` : range
                    }
                    return `===== ${m.sym.id} ${lines(m.sym)} =====\n${body}`
                } catch (err) {
                    return `Error reading ${m.sym.id}: ${errorMessage(err)}`
                }
            }).join('\n\n')
        })
        return out.join('\n\n')
    },
    {
        name: 'read_symbol',
        description: READ_SYMBOL_DESCRIPTION,
        schema: readSymbolSchema,
    }
)

export const callGraphTools = [getFileOutlineTool, getSymbolRelationTool, readSymbolTool]

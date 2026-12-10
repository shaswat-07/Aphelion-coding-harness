import { createAgent, tool, modelCallLimitMiddleware, toolCallLimitMiddleware, SystemMessage, HumanMessage, AIMessage, ToolMessage } from 'langchain'
import type { SubagentSpec, Runtime, GithubResearchContext } from './types.js'
import { researchQuerySchema } from './schema.js'
import { mcpAdapter } from '../mcp/client.js'
import { createTruncateToolOutputMiddleware, cloneFirstGuard, emptyResponseGuard } from '../middleware/middleware.js'
import {
    GITHUB_SUBAGENT_PROMPT,
    DOCS_SUBAGENT_PROMPT,
    GITHUB_RESEARCH_DESCRIPTION,
    DOCS_RESEARCH_DESCRIPTION,
} from '../agent/prompts.js'
import { errorMessage, truncate } from './output.js'
import { createModel } from '../agent/model.js'
import { readFileTool, searchFileTool,cloneRepoTool, grepSearchTool } from './tools.js'
import { callGraphTools, repoMapMiddleware, symbolBudgetMiddleware, CALL_GRAPH_TOOL_NAMES } from '../indexer/index.js'
import path from 'node:path'
import { normalizeToolPath } from './fileHelpers.js'



function withClonePath(report: string, ctx: GithubResearchContext): string {
    if (!ctx.repoPath) return report
    const rel = path.relative(ctx.rootcwd, ctx.repoPath).split(path.sep).join('/')
    if (rel === '..' || rel.startsWith('../')) return report
    const body = report.replace(/^\s*Local clone:.*\n?/i, '')
    return `Local clone: ${rel} (absolute: ${path.resolve(ctx.rootcwd, rel)}). The repo is on disk there: ` +
        `use this exact folder with read_user_file / grep_search / search_user_file, never a guessed path.\n\n${body}`
}


const SUBAGENT_TOOL_OUTPUT_CHARS = 40_000

const UNCUT_CODE_TOOLS = new Set([...CALL_GRAPH_TOOL_NAMES, 'read_user_file'])

const SUBAGENT_REPORT_CHARS = 40_000

const SUBAGENT_MODEL_CALLS = 20

const SUBAGENT_TOOL_CALLS = 15

const SUBAGENT_RECURSION_LIMIT = SUBAGENT_MODEL_CALLS * 6 + 10

const CALL_LIMIT_MESSAGE = 'Model call limits exceeded'


const TOOL_LIMIT_MESSAGE = 'Tool call limit exceeded'
const isLimitText = (text: string | undefined) => !!text && (text.startsWith(CALL_LIMIT_MESSAGE) || text.startsWith(TOOL_LIMIT_MESSAGE))


const CODE_READ_TOOLS = new Set(['read_user_file', 'read_symbol'])
const SOURCE_PATH = /^[\w@.\-/]+\.(py|pyi|ts|tsx|mts|cts|js|jsx|mjs|cjs|go|rs|java|rb|c|cc|cpp|h|hpp)$/

export function limitHandoff(report: string, messages: any[], ctx: GithubResearchContext | undefined): string {
    const argsById = new Map<string, { name: string, args: any }>()
    for (const m of messages) if (AIMessage.isInstance(m)) for (const tc of m.tool_calls ?? []) argsById.set(tc.id ?? '', { name: tc.name, args: tc.args })


    const reads: { label: string, text: string }[] = []
    for (const m of messages) {
        if (!ToolMessage.isInstance(m) || m.status === 'error') continue
        const call = argsById.get(m.tool_call_id)
        if (!call || !CODE_READ_TOOLS.has(call.name)) continue
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        if (/already read earlier/.test(text) && text.length < 400) continue
        const what = call.name === 'read_symbol'
            ? (call.args?.symbols ?? []).join(', ')
            : (call.args?.files ?? []).map((f: any) => `${f.path}${f.startLine || f.endLine ? ` ${f.startLine ?? 1}-${f.endLine ?? ''}` : ''}`).join(', ')
        reads.push({ label: `${call.name}: ${what}`, text })
    }


    const readFiles = new Set<string>()
    if (ctx) {
        const rel = (abs: string) => path.relative(ctx.rootcwd, abs).split(path.sep).join('/')
        for (const f of ctx.filesRead ?? []) readFiles.add(rel(f))
        for (const f of Object.keys(ctx.partialReads ?? {})) readFiles.add(rel(f))
        for (const r of reads) for (const id of r.label.replace(/^read_symbol: /, '').split(', ')) {
            if (r.label.startsWith('read_symbol') && id.includes(':')) readFiles.add(normalizeToolPath(id.slice(0, id.lastIndexOf(':')), ctx))
        }
    }
    const clone = ctx?.repoPath ? path.relative(ctx.rootcwd, ctx.repoPath).split(path.sep).join('/') : undefined
    const outlined = new Set<string>()
    const addOutlined = (line: string) => {
        const p = line.trim()
        if (!SOURCE_PATH.test(p)) return
        outlined.add(clone && !p.startsWith('.tmp/') ? `${clone}/${p}` : p)
    }
    for (const map of Object.values(ctx?.repoMaps ?? {})) for (const line of map.split('\n')) if (!line.startsWith(' ')) addOutlined(line)
    for (const m of messages) {
        if (!ToolMessage.isInstance(m) || argsById.get(m.tool_call_id)?.name !== 'get_file_outline') continue
        for (const block of String(m.content).split('\n\n')) addOutlined(block.split('\n')[0] ?? '')
    }
    const notRead = [...outlined].filter((f) => !readFiles.has(f)).slice(0, 60)
    const notReadSection = notRead.length
        ? `\n\n===== NOT READ, OUTLINE ONLY (${notRead.length}) =====\n` +
          `The subagent ran out of calls before reading these. Their functions/types with signatures and line ranges are in the repo map ` +
          `(your system prompt) or get_file_outline: BUILD them from the outline. read_symbol only the few whose behaviour you cannot infer.\n` +
          notRead.map((f) => `- ${f}`).join('\n')
        : ''

    const header = `\n\n===== CODE THE SUBAGENT READ (verbatim, ${reads.length} reads; do not re-read these) =====`
    let budget = SUBAGENT_REPORT_CHARS - report.length - notReadSection.length - header.length - 300
    const included: string[] = []
    const skipped: string[] = []
    for (const r of reads) {
        const block = `\n--- ${r.label} ---\n${r.text}`
        if (block.length <= budget) { included.push(block); budget -= block.length }
        else skipped.push(r.label)
    }
    const skippedNote = skipped.length ? `\n[did not fit the ${SUBAGENT_REPORT_CHARS}-char hand-off, re-read only if needed: ${skipped.join('; ')}]` : ''
    console.log(`[subagent] limit hand-off: report ${report.length} chars + ${included.length}/${reads.length} reads verbatim + ${notRead.length} outline-only files`)
    return `${report}${reads.length ? header + included.join('') + skippedNote : ''}${notReadSection}`
}


function createSubagentTool({ name, description, systemPrompt, tools, middleware = [] }: SubagentSpec) {

    const reportModel = createModel()
    const subagent = createAgent({
        model: createModel(),
        tools,
        systemPrompt,
        middleware: [

            createTruncateToolOutputMiddleware(SUBAGENT_TOOL_OUTPUT_CHARS, UNCUT_CODE_TOOLS),

            cloneFirstGuard(),
            emptyResponseGuard(),
            ...middleware,

            modelCallLimitMiddleware({ runLimit: SUBAGENT_MODEL_CALLS, exitBehavior: 'end' }),
            toolCallLimitMiddleware({ runLimit: SUBAGENT_TOOL_CALLS, exitBehavior: 'continue' }),
        ],
    })

    return tool(
        async ({ query }, config: Runtime) => {

            const subagentContext: GithubResearchContext | undefined = config?.context
                ? {
                    ...config.context, filesRead: [], partialReads: {}, repoLink: '', repoPath: '',
                    callGraphs: config.context.callGraphs ?? {}, callGraphStale: false, repoMaps: {}, researchQuery: query,

                    symbolReadCount: 0, readSymbolIds: new Set<string>(),
                }
                : undefined
            const report = await runResearch(query, config, subagentContext)
            if (!subagentContext || !config?.context) return report
            config.context.callGraphs = subagentContext.callGraphs


            const maps = subagentContext.repoMaps ?? {}
            if (Object.keys(maps).length) {
                config.context.repoMaps = Object.assign(config.context.repoMaps ?? {}, maps)
                return `${withClonePath(report, subagentContext)}\n\n[repo map] The ~3k-token repo map of ${Object.keys(maps).join(', ')} ` +
                    `(top-ranked functions/types with signatures + line ranges) is now in YOUR system prompt. Use it instead of re-reading files.`
            }
            return withClonePath(report, subagentContext)
        },
        {
            name,
            description,
            schema: researchQuerySchema,
        }
    )


    async function runResearch(query: string, config: Runtime, subagentContext: GithubResearchContext | undefined): Promise<string> {
            try {
                const result = await subagent.invoke(
                    { messages: [{ role: 'user', content: query }] },

                    { signal: config?.signal, recursionLimit: SUBAGENT_RECURSION_LIMIT, context: subagentContext }
                )


                const steps = result.messages.filter((m: any) => m.tool_calls?.length).map((m: any) => m.tool_calls)
                const toolCallCount = steps.reduce((n: number, calls: any[]) => n + calls.length, 0)
                console.log(`\n[${name}] ${steps.length} model calls with tools, ${toolCallCount} tool calls:`)
                steps.forEach((calls: any[], i: number) => calls.forEach((tc: any) =>
                    console.log(`  step ${i + 1}: ${tc.name} ${truncate(JSON.stringify(tc.args), 200)}`)))
                if (subagentContext?.repoLink) {
                    console.log(`[${name}] repo: ${subagentContext.repoLink} | full reads: ${subagentContext.filesRead.length} | partial reads: ${JSON.stringify(subagentContext.partialReads)}`)
                }
                let report = result.messages.at(-1)?.text?.trim()
                if (isLimitText(report)) {
                    console.log(`[${name}] hit its call limit (${report!.slice(0, 40)}...), asking for a report from what it found`)
                    const history = result.messages.filter((m: any) => !(AIMessage.isInstance(m) && !m.tool_calls?.length && isLimitText(m.text?.trim())))
                    const final = await reportModel.invoke([
                        new SystemMessage(systemPrompt),
                        ...history,
                        new HumanMessage('You are out of tool calls. Write your final report NOW from what you found above, following the report rules. ' +
                            'The code you read is attached VERBATIM after your report automatically, so do not re-quote it: explain the design, ' +
                            'how the pieces connect, and what you could not check.'),
                    ], { signal: config?.signal })
                    report = limitHandoff(final.text?.trim() ?? '', result.messages, subagentContext)
                }
                return report ? truncate(report, SUBAGENT_REPORT_CHARS) : `${name}: subagent returned no findings.`
            } catch (err) {
                if (config?.signal?.aborted) throw err
                return `${name} failed: ${errorMessage(err)}`
            }
    }
}



export async function createResearchTools() {
    const [githubTools, docsTools] = await Promise.all([
        mcpAdapter.listTools('github'),
        mcpAdapter.listTools('docs'),
    ])

    const githubResearchTool = createSubagentTool({
        name: 'github_research',
        description: GITHUB_RESEARCH_DESCRIPTION,
        systemPrompt: GITHUB_SUBAGENT_PROMPT,


        tools: [...githubTools, cloneRepoTool, grepSearchTool, searchFileTool, readFileTool, ...callGraphTools],
        middleware: [repoMapMiddleware(), symbolBudgetMiddleware()],
    })


    const docsResearchTool = createSubagentTool({
        name: 'docs_research',
        description: DOCS_RESEARCH_DESCRIPTION,
        systemPrompt: DOCS_SUBAGENT_PROMPT,
        tools: docsTools,
    })


    return { githubResearchTool, docsResearchTool }
}

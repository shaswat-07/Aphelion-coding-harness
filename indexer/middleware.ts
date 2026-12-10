













import { createMiddleware, ToolMessage } from 'langchain'
import path from 'node:path'
import type { GithubResearchContext } from '../tools/types.js'
import { errorMessage } from '../tools/output.js'
import { CALL_GRAPH_TOOL_NAMES } from './tools.js'
import { callGraphSystemPrompt } from './prompts.js'
import { hasCallGraph, indexDirectory, MIN_FILES_FOR_CALL_GRAPH } from './callGraph.js'
import { rankSymbols } from './rank.js'
import { renderRepoMap, REPO_MAP_TOKEN_BUDGET } from './repoMap.js'

const toPosix = (p: string) => p.split(path.sep).join('/')


export async function buildRepoMap(ctx: GithubResearchContext): Promise<string> {
    if (!ctx.repoPath) return ''
    const relativeFolder = path.relative(ctx.rootcwd, ctx.repoPath)
    if (relativeFolder === '..' || relativeFolder.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFolder)) return ''
    const key = toPosix(relativeFolder)
    const absolute = path.resolve(ctx.rootcwd, key)
    if (ctx.repoMaps?.[key]) return `\n[repo map] Already in your system prompt. Clone path: ${key} (absolute: ${absolute})`
    try {
        const started = Date.now()
        const graph = indexDirectory(ctx, key)
        if (!graph) return `\n[repo map] "${key}" has fewer than ${MIN_FILES_FOR_CALL_GRAPH} source files, so no index: read its files directly. Clone path: ${key} (absolute: ${absolute})`
        const parsedMs = Date.now() - started

        const ranked = await rankSymbols(graph, [ctx.userPrompt, ctx.researchQuery].filter(Boolean).join('\n'))
        ctx.repoMaps = { ...(ctx.repoMaps ?? {}), [key]: renderRepoMap(graph, ranked, ctx.rootcwd) }
        console.log(`[indexer] ${key}: ${graph.fileCount} files, ${graph.symbolTable.size} functions, ${graph.typeTable.size} types parsed in ${parsedMs}ms; ` +
            `ranked ${ranked.symbols.length} symbols with ${ranked.algorithm} in ${Date.now() - started - parsedMs}ms; repo map ${ctx.repoMaps[key]!.length} chars (budget ~${REPO_MAP_TOKEN_BUDGET} tokens) injected into the subagent`)
        return `\n[repo map] Indexed ${graph.fileCount} files with tree-sitter. The repo map (folder tree of the whole repo + the top-ranked functions/types ` +
            `across ALL files, symbol-level PageRank) is now in your system prompt. Start from them; use get_file_outline / get_symbol_relation / read_symbol for more.\n` +
            `Clone path: ${key} (absolute: ${absolute})`
    } catch (err) {
        console.log(`[indexer] could not index ${key}: ${errorMessage(err)}`)
        return `\n[repo map] Could not index "${key}" (${errorMessage(err)}): explore it with search_user_file, grep_search and read_user_file. Clone path: ${key} (absolute: ${absolute})`
    }
}

export const repoMapMiddleware = () => createMiddleware({
    name: 'RepoMapMiddleware',

    wrapModelCall: async (request, handler) => {
        const ctx = request.runtime.context as GithubResearchContext | undefined
        if (!hasCallGraph(ctx)) {
            return handler({
                ...request,
                tools: request.tools.filter((t) => !CALL_GRAPH_TOOL_NAMES.has((t as { name?: string }).name ?? '')),
            })
        }
        const maps = Object.values(ctx!.repoMaps ?? {})
        return handler({
            ...request,
            systemMessage: request.systemMessage.concat(`${callGraphSystemPrompt(Object.keys(ctx!.callGraphs!))}\n\n${maps.join('\n\n')}`),
        })
    },

    wrapToolCall: async (request, handler) => {
        const ctx = request.runtime.context as GithubResearchContext | undefined
        const { name, id } = request.toolCall

        if (CALL_GRAPH_TOOL_NAMES.has(name) && !hasCallGraph(ctx)) {
            return new ToolMessage({
                tool_call_id: id ?? '',
                name,
                status: 'error',
                content: `${name} is not available: no repo has been cloned and indexed yet. Call clone_git_repo first, or use search_user_file, grep_search and read_user_file.`,
            })
        }

        const result = await handler(request)
        if (name === 'clone_git_repo' && ctx?.repoLink) {
            const note = await buildRepoMap(ctx)
            if (note && ToolMessage.isInstance(result) && typeof result.content === 'string') result.content += note
        }
        return result
    },
})

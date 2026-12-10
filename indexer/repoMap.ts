

import path from 'node:path'
import type { CallGraphIndex } from './types.js'
import type { RankedSymbol, SymbolRankResult } from './rank.js'

export const REPO_MAP_TOKEN_BUDGET = 3000

const CHARS_PER_TOKEN = 3.5
const estimateTokens = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN)

const TREE_BUDGET_SHARE = 0.25

function relativeTo(graph: CallGraphIndex) {
    const prefix = graph.rootDir === '.' ? '' : `${graph.rootDir}/`
    return (f: string) => (f.startsWith(prefix) ? f.slice(prefix.length) : f)
}

interface Folder { files: number, shown: number, children: Map<string, Folder> }
const newFolder = (): Folder => ({ files: 0, shown: 0, children: new Map() })


function folderTree(graph: CallGraphIndex, shownFiles: Set<string>, maxDepth: number): string {
    const rel = relativeTo(graph)
    const root = newFolder()
    for (const file of graph.files.keys()) {
        const parts = rel(file).split('/').slice(0, -1)
        let node = root
        root.files++
        if (shownFiles.has(file)) root.shown++
        for (const part of parts.slice(0, maxDepth)) {
            node = node.children.get(part) ?? node.children.set(part, newFolder()).get(part)!
            node.files++
            if (shownFiles.has(file)) node.shown++
        }
    }
    const lines: string[] = []
    const walk = (node: Folder, depth: number) => {
        for (const [name, child] of [...node.children].sort(([a], [b]) => a.localeCompare(b))) {
            lines.push(`${'  '.repeat(depth)}${name}/ ${child.files}${child.shown ? ` (${child.shown} below)` : ''}`)
            walk(child, depth + 1)
        }
    }
    walk(root, 0)
    return lines.join('\n')
}


function symbolSection(graph: CallGraphIndex, picked: RankedSymbol[]): string {
    const rel = relativeTo(graph)
    const byFile = new Map<string, RankedSymbol[]>()
    for (const s of picked) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s])
    const out: string[] = []
    for (const [file, syms] of byFile) {
        out.push(`${rel(file)}`)

        const lineNo = (s: RankedSymbol) => Number(s.line.match(/\((\d+)-\d+\)$/)?.[1] ?? 0)
        for (const s of syms.sort((a, b) => lineNo(a) - lineNo(b))) out.push(`  ${s.line}`)
    }
    return out.join('\n')
}

export function renderRepoMap(graph: CallGraphIndex, ranked: SymbolRankResult, workspaceRoot: string, budget = REPO_MAP_TOKEN_BUDGET): string {
    const absolute = path.resolve(workspaceRoot, graph.rootDir)
    const langs = new Map<string, number>()
    for (const s of graph.files.values()) langs.set(s.analysis.language, (langs.get(s.analysis.language) ?? 0) + 1)

    const header = [
        `===== REPO MAP: ${graph.rootDir} (budget ~${budget} tokens) =====`,
        `Clone path (relative to the workspace root; prefix it to every path below): ${graph.rootDir}  | absolute: ${absolute}`,
        `Indexed ${graph.fileCount} files (${[...langs].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}), ` +
        `${graph.symbolTable.size} functions/methods, ${graph.typeTable.size} types. Tests/examples/benches not indexed.`,
    ].join('\n')
    const footer = [
        `===== END REPO MAP =====`,
        `Ranking covered every symbol in the repo; only the best fit the budget. The full call graph is in memory: ` +
        `get_file_outline / get_symbol_relation / read_symbol reach ANY indexed file or symbol ("${graph.rootDir}/<path>:<name>"). Never invent paths.`,
    ].join('\n')

    const render = (k: number, depth: number) => {
        const picked = ranked.symbols.slice(0, k)
        const shownFiles = new Set(picked.map((s) => s.file))
        return [
            header,
            `Folders (files; "N below" = files with symbols listed below):`,
            folderTree(graph, shownFiles, depth),
            `Top ${picked.length} of ${ranked.symbols.length} symbols by ${ranked.algorithm} (file graph -> referenced symbols)` +
            (ranked.personalized.length ? `, boosted by query words: ${ranked.personalized.slice(0, 20).join(', ')}` : '') + ':',
            symbolSection(graph, picked),
            footer,
        ].join('\n')
    }


    const fixed = estimateTokens(render(0, 0))
    let depth = 3
    while (depth > 1 && estimateTokens(render(0, depth)) - fixed > budget * TREE_BUDGET_SHARE) depth--


    let lo = 0, hi = ranked.symbols.length
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (estimateTokens(render(mid, depth)) <= budget) lo = mid
        else hi = mid - 1
    }
    return render(lo, depth)
}

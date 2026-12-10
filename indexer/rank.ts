





import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CallGraphIndex } from './types.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RANK_SCRIPT = path.join(HERE, 'rank.py')
const RANK_TIMEOUT_MS = 30_000
export const TOP_FILES = 10


function pythonBin(): string {
    if (process.env.INDEXER_PYTHON) return process.env.INDEXER_PYTHON
    const venv = path.join(HERE, '.venv', 'bin', 'python')
    return fs.existsSync(venv) ? venv : 'python3'
}

export interface RankResult {
    top: { file: string, score: number }[]
    algorithm: string
    personalized: string[]
}



const STOP_WORDS = new Set(['with', 'that', 'this', 'from', 'what', 'which', 'where', 'when', 'have', 'into', 'their',
    'about', 'should', 'would', 'could', 'make', 'build', 'need', 'needs', 'repo', 'repository', 'code', 'file', 'files',
    'https', 'http', 'github', 'com', 'mono', 'version', 'mini', 'like', 'also', 'them', 'each', 'every', 'using', 'used', 'they',
    'proper', 'must', 'able', 'provide', 'provides', 'feature', 'features', 'necessary', 'neccessary', 'source', 'sure',
    'instead', 'then', 'than', 'study', 'research', 'rebuild', 'implement', 'want', 'know', 'show', 'explain', 'work', 'works'])
const SHORT_STOP_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'is', 'it', 'its', 'as', 'at',
    'by', 'for', 'be', 'do', 'so', 'we', 'i', 'you', 'all', 'any', 'how', 'are', 'can', 'not', 'but', 'up'])









function queryWords(query: string | undefined): string[] {
    const words = new Set<string>()
    const seq: string[] = []
    for (const token of (query ?? '').match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []) {
        const whole = token.toLowerCase()
        if (whole.length >= 4) words.add(whole)
        for (const part of token.split(/(?<=[a-z0-9])(?=[A-Z])|_/).map((p) => p.toLowerCase()).filter(Boolean)) {
            if (part.length >= 4) words.add(part)
            if (!STOP_WORDS.has(part) && !SHORT_STOP_WORDS.has(part)) seq.push(part)
            else seq.push('|')
        }
    }
    for (let i = 0; i < seq.length; i++) {
        for (let n = 2; n <= 3 && i + n <= seq.length; n++) {
            const gram = seq.slice(i, i + n)
            if (!gram.includes('|')) words.add(gram.join(''))
        }
    }
    for (const w of [...words]) if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) words.add(w.slice(0, -1))
    return [...words].filter((w) => w.length >= 4 && !STOP_WORDS.has(w))
}

function personalization(graph: CallGraphIndex, query: string | undefined): { weights: Record<string, number> | null, words: string[] } {
    const words = queryWords(query)
    if (!words.length) return { weights: null, words: [] }
    const perFile = new Map<string, Map<string, number>>()
    const docFreq = new Map<string, number>()
    for (const [file, state] of graph.files) {
        const rel = (graph.rootDir === '.' ? file : file.slice(graph.rootDir.length + 1)).toLowerCase()
        const names = [...state.analysis.symbols.keys(), ...state.analysis.typeMap.keys()].map((n) => n.toLowerCase())
        const exact = new Set(names.flatMap((n) => n.split('$')))
        const joined = names.join(' ')
        const hits = new Map<string, number>()
        for (const w of words) {
            const strength = exact.has(w) ? 3 : rel.includes(w) ? 2 : joined.includes(w) ? 1 : 0
            if (strength) { hits.set(w, strength); docFreq.set(w, (docFreq.get(w) ?? 0) + 1) }
        }
        if (hits.size) perFile.set(file, hits)
    }
    const n = graph.files.size
    const weights: Record<string, number> = {}
    for (const [file, hits] of perFile) {
        let score = 0
        for (const [w, strength] of hits) score += strength * Math.log(1 + n / docFreq.get(w)!)
        weights[file] = score * score
    }
    return perFile.size ? { weights, words: [...docFreq].sort((a, b) => a[1] - b[1]).map(([w]) => w) } : { weights: null, words: [] }
}

function runPython(payload: string): Promise<{ top: [string, number][], algorithm: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(pythonBin(), [RANK_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], timeout: RANK_TIMEOUT_MS })
        let out = '', err = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { err += d })
        child.on('error', reject)


        child.stdin.on('error', () => {})
        child.on('close', (code) => {
            if (code !== 0) return reject(new Error(err.trim().split('\n').at(-1) || `rank.py exited with ${code}`))
            try { resolve(JSON.parse(out)) } catch (e) { reject(e) }
        })
        child.stdin.end(payload)
    })
}


function rankByInDegree(graph: CallGraphIndex, n: number) {
    const score = new Map<string, number>()
    for (const [file, s] of graph.files) if (s.analysis.symbols.size + s.analysis.typeMap.size > 0) score.set(file, 0)
    for (const deps of graph.fileDeps.values()) for (const [to, w] of deps) if (score.has(to)) score.set(to, score.get(to)! + Math.sqrt(w))
    const total = [...score.values()].reduce((a, b) => a + b, 0) || 1
    return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([file, s]) => ({ file, score: s / total }))
}




const QUERY_EDGE_BOOST = 10



const QUERY_ALPHA = 0.5


export async function rankFiles(graph: CallGraphIndex, query?: string, n = TOP_FILES): Promise<RankResult> {
    const { weights, words } = personalization(graph, query)
    const edges: [string, string, number][] = []
    for (const [from, deps] of graph.fileDeps) {
        for (const [to, count] of deps) edges.push([from, to, Math.sqrt(count) * (weights?.[to] ? QUERY_EDGE_BOOST : 1)])
    }

    const candidates = [...graph.files].filter(([, s]) => s.analysis.symbols.size + s.analysis.typeMap.size > 0).map(([f]) => f)
    const payload = JSON.stringify({ nodes: [...graph.files.keys()], edges, personalization: weights, candidates, top: n, alpha: weights ? QUERY_ALPHA : 0.85 })
    try {
        const result = await runPython(payload)
        return { top: result.top.map(([file, score]) => ({ file, score })), algorithm: result.algorithm, personalized: words }
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        console.log(`[indexer] PageRank via python failed (${reason}); falling back to in-degree ranking`)
        return { top: rankByInDegree(graph, n || graph.files.size), algorithm: `in-degree fallback (python networkx unavailable: ${reason})`, personalized: [] }
    }
}












const SAME_FILE_SHARE = 0.25
const BASE_SHARE = 0.3
const NESTED_PENALTY = 0.2

export interface RankedSymbol {
    id: string
    file: string
    kind: 'fn' | 'type'
    line: string
    score: number
}

export interface SymbolRankResult {
    symbols: RankedSymbol[]
    fileRank: Map<string, number>
    algorithm: string
    personalized: string[]
}


const MAX_FN_CHARS = 140
const MAX_TYPE_CHARS = 260
const oneLine = (s: string, max: number) => {
    const flat = s.replace(/\s+/g, ' ').trim()
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
const fileOfId = (id: string) => id.slice(0, id.lastIndexOf(':'))

export async function rankSymbols(graph: CallGraphIndex, query?: string): Promise<SymbolRankResult> {
    const files = await rankFiles(graph, query, 0)
    const fileRank = new Map(files.top.map((t) => [t.file, t.score]))
    const rankOf = (f: string) => fileRank.get(f) ?? 0


    const refs = new Map<string, Map<string, number>>()
    const addRef = (from: string, to: string, w: number) => {
        const m = refs.get(from) ?? refs.set(from, new Map()).get(from)!
        m.set(to, Math.max(m.get(to) ?? 0, w))
    }
    for (const [caller, callees] of graph.calleesMap) {
        const from = fileOfId(caller)
        for (const callee of callees) addRef(from, callee, fileOfId(callee) === from ? SAME_FILE_SHARE : 1)
    }
    for (const [file, types] of graph.typeImportsMap) for (const t of types) addRef(file, t, 1)

    const score = new Map<string, number>()
    for (const [from, targets] of refs) {
        let out = 0
        for (const w of targets.values()) out += w
        const share = rankOf(from) / (out || 1)
        for (const [to, w] of targets) score.set(to, (score.get(to) ?? 0) + share * w)
    }


    const words = queryWords(query)
    const symbolNames = new Map<string, string[]>()
    for (const id of [...graph.symbolTable.keys(), ...graph.typeTable.keys()]) {
        symbolNames.set(id, id.slice(id.lastIndexOf(':') + 1).toLowerCase().split('$'))
    }
    const docFreq = new Map<string, number>()
    for (const segs of symbolNames.values()) for (const w of words) if (segs.some((s) => s.includes(w))) docFreq.set(w, (docFreq.get(w) ?? 0) + 1)
    const total = symbolNames.size
    const boostOf = (id: string) => {
        let b = 0
        for (const w of words) {
            const df = docFreq.get(w)
            if (!df) continue
            const segs = symbolNames.get(id)!
            const strength = segs.includes(w) ? 1 : segs.some((s) => s.includes(w)) ? 0.3 : 0
            b += strength * Math.log(1 + total / df)
        }

        return 1 + b * b
    }

    const symbols: RankedSymbol[] = []
    for (const [file, state] of graph.files) {
        const { symbols: fns, typeMap } = state.analysis
        const defs = fns.size + typeMap.size
        if (!defs) continue
        const base = BASE_SHARE * rankOf(file) / defs
        for (const sym of fns.values()) {
            const parts = sym.name.split('$')
            const nested = parts.length > 1 && !typeMap.has(parts.slice(0, -1).join('$'))
            const s = ((score.get(sym.id) ?? 0) + base) * boostOf(sym.id) * (nested ? NESTED_PENALTY : 1)
            symbols.push({ id: sym.id, file, kind: 'fn', line: `${oneLine(sym.signature, MAX_FN_CHARS)} (${sym.startLine}-${sym.endLine})`, score: s })
        }
        for (const t of typeMap.values()) {
            const s = ((score.get(t.id) ?? 0) + base) * boostOf(t.id)
            symbols.push({ id: t.id, file, kind: 'type', line: oneLine(t.signature, MAX_TYPE_CHARS), score: s })
        }
    }
    symbols.sort((a, b) => b.score - a.score)
    return { symbols, fileRank, algorithm: files.algorithm, personalized: files.personalized }
}

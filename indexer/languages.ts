

import Parser from 'web-tree-sitter'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export type LangId = 'typescript' | 'tsx' | 'javascript' | 'python' | 'go' | 'rust' | 'java' | 'c' | 'cpp' | 'ruby'


const EXTENSIONS: Record<string, LangId> = {
    ts: 'typescript', mts: 'typescript', cts: 'typescript',
    tsx: 'tsx',
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    py: 'python',
    go: 'go',
    rs: 'rust',
    java: 'java',
    c: 'c', h: 'c',
    cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
    rb: 'ruby',
}

export const SOURCE_EXTENSIONS = Object.keys(EXTENSIONS)

export function languageOf(filePath: string): LangId | undefined {
    const dot = filePath.lastIndexOf('.')
    return dot === -1 ? undefined : EXTENSIONS[filePath.slice(dot + 1).toLowerCase()]
}

await Parser.init()

const parsers = new Map<LangId, Parser>()
await Promise.all([...new Set(Object.values(EXTENSIONS))].map(async (id) => {
    const language = await Parser.Language.load(require.resolve(`tree-sitter-wasms/out/tree-sitter-${id}.wasm`))
    const parser = new Parser()
    parser.setLanguage(language)
    parsers.set(id, parser)
}))


export function parse(lang: LangId, code: string): Parser.Tree {
    return parsers.get(lang)!.parse(code)
}

export type SyntaxNode = Parser.SyntaxNode

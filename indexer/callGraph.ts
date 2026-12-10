





import fs from 'node:fs'
import path from 'node:path'
import { analyseFile } from './analyseFile.js'
import { languageOf } from './languages.js'
import { createModuleIndex, resolveModule, joinModule, readWorkspacePackage, isWorkspacePackage, type ModuleIndex, type WorkspacePackages } from './resolve.js'
import type { CallGraphIndex, FileAnalysis, FileState, Symbols, TypeDef, UnresolvedImport, ImportBinding } from './types.js'
import type { AgentContext } from '../agent/types.js'

export const MIN_FILES_FOR_CALL_GRAPH = 7

const MAX_INDEX_FILES = 15000
const MAX_FILE_BYTES = 1_000_000


const MAX_TYPE_HOPS = 0
const MAX_CALL_HOPS = 3


const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', '__pycache__',
    'venv', 'site-packages', 'test', 'tests', '__tests__', '__mocks__', 'e2e', 'examples', 'example', 'bench',
    'benchmarks', 'fixtures', 'testdata'])
const TEST_FILE = /(\.(test|spec|bench)\.[cm]?[jt]sx?$)|(_test\.(go|py)$)|(^test_.*\.py$)|(Test\.java$)|(_spec\.rb$)/


const isIgnoredDir = (name: string) => IGNORED_DIRS.has(name) || name.startsWith('.')
const isSourceFile = (name: string) => !!languageOf(name) && !name.endsWith('.d.ts') && !TEST_FILE.test(name)

const toPosix = (p: string) => p.split(path.sep).join('/')

function listSourceFiles(dir: string, limit: number, packageJsons?: string[]): string[] {
    const found: string[] = []
    let level = [dir]
    while (level.length && found.length < limit) {
        const next: string[] = []
        for (const current of level) {
            let entries: fs.Dirent[]
            try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
            for (const entry of entries) {
                const fullPath = path.join(current, entry.name)
                if (entry.isDirectory()) {
                    if (!isIgnoredDir(entry.name)) next.push(fullPath)
                } else if (entry.isFile() && isSourceFile(entry.name)) {
                    if (found.length >= limit) return found
                    found.push(fullPath)
                } else if (packageJsons && entry.isFile() && entry.name === 'package.json') {
                    packageJsons.push(fullPath)
                }
            }
        }
        level = next
    }
    return found
}


export function needsCallGraph(absDir: string): boolean {
    return listSourceFiles(absDir, MIN_FILES_FOR_CALL_GRAPH).length >= MIN_FILES_FOR_CALL_GRAPH
}





function scanFile(workspaceRoot: string, fullPath: string, stat?: fs.Stats): FileState | undefined {
    try {
        const st = stat ?? fs.statSync(fullPath)
        if (st.size > MAX_FILE_BYTES) return undefined
        const lang = languageOf(fullPath)
        if (!lang) return undefined
        const relPath = toPosix(path.relative(workspaceRoot, fullPath))
        const code = fs.readFileSync(fullPath, 'utf8')
        return { analysis: analyseFile(relPath, code, lang), mtimeMs: st.mtimeMs, size: st.size }
    } catch {
        return undefined
    }
}



export function buildCallGraph(workspaceRoot: string, scanDir = '.'): CallGraphIndex {
    const files = new Map<string, FileState>()
    const packageJsons: string[] = []
    for (const fullPath of listSourceFiles(path.resolve(workspaceRoot, scanDir), MAX_INDEX_FILES, packageJsons)) {
        const state = scanFile(workspaceRoot, fullPath)
        if (state) files.set(state.analysis.filePath, state)
    }
    return linkGraph(toPosix(path.normalize(scanDir)), files, readPackages(workspaceRoot, packageJsons))
}


function readPackages(workspaceRoot: string, packageJsons: string[]): WorkspacePackages {
    const packages: WorkspacePackages = {}
    for (const file of packageJsons) {
        try {
            const entry = readWorkspacePackage(JSON.parse(fs.readFileSync(file, 'utf8')), toPosix(path.relative(workspaceRoot, path.dirname(file))))
            if (entry && !packages[entry[0]]) packages[entry[0]] = entry[1]
        } catch {                              }
    }
    return packages
}

export interface GraphUpdate {
    graph: CallGraphIndex
    added: string[]
    modified: string[]
    removed: string[]
}




export function updateCallGraph(workspaceRoot: string, graph: CallGraphIndex): GraphUpdate {
    const added: string[] = [], modified: string[] = [], removed: string[] = []
    const files = new Map<string, FileState>()
    const packageJsons: string[] = []

    for (const fullPath of listSourceFiles(path.resolve(workspaceRoot, graph.rootDir), MAX_INDEX_FILES, packageJsons)) {
        const relPath = toPosix(path.relative(workspaceRoot, fullPath))
        let st: fs.Stats
        try { st = fs.statSync(fullPath) } catch { continue }
        const cached = graph.files.get(relPath)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            files.set(relPath, cached)
            continue
        }
        const state = scanFile(workspaceRoot, fullPath, st)
        if (!state) continue
        files.set(relPath, state);
        (cached ? modified : added).push(relPath)
    }
    for (const relPath of graph.files.keys()) if (!files.has(relPath)) removed.push(relPath)

    if (!added.length && !modified.length && !removed.length) return { graph, added, modified, removed }
    return { graph: linkGraph(graph.rootDir, files, readPackages(workspaceRoot, packageJsons)), added, modified, removed }
}





function isInternalSource(modules: ModuleIndex, lang: FileAnalysis['language'], source: string): boolean {
    if (source.startsWith('.')) return true
    if (isWorkspacePackage(modules, source)) return true
    if (lang === 'rust') return /^(crate|self|super)(::|$)/.test(source)
    return false
}

function linkGraph(rootDir: string, files: Map<string, FileState>, packages: WorkspacePackages): CallGraphIndex {
    const scans = new Map<string, FileAnalysis>()
    for (const [relPath, state] of files) scans.set(relPath, state.analysis)
    const modules: ModuleIndex = createModuleIndex(scans.keys(), packages)
    const outLinesByFile = new Map<string, string>()
    const symbolTable = new Map<string, Symbols>()
    const typeTable = new Map<string, TypeDef>()
    const calleesMap = new Map<string, Set<string>>()
    const callersMap = new Map<string, Set<string>>()
    const typeImportsMap = new Map<string, Set<string>>()
    const typeUsedByMap = new Map<string, Set<string>>()
    const unresolvedImports = new Map<string, UnresolvedImport[]>()
    const fileDeps = new Map<string, Map<string, number>>()


    for (const scan of scans.values()) {
        outLinesByFile.set(scan.filePath, scan.outline)
        typeImportsMap.set(scan.filePath, new Set())
        fileDeps.set(scan.filePath, new Map())
        for (const sym of scan.symbols.values()) {
            symbolTable.set(sym.id, sym)
            calleesMap.set(sym.id, new Set())
            callersMap.set(sym.id, new Set())
        }
        for (const typeDef of scan.typeMap.values()) {
            typeTable.set(typeDef.id, typeDef)
            typeUsedByMap.set(typeDef.id, new Set())
        }
    }

    const addFileDep = (from: string, to: string, weight = 1) => {
        if (from === to) return
        const deps = fileDeps.get(from)!
        deps.set(to, (deps.get(to) ?? 0) + weight)
    }
    const fileOf = (id: string) => id.slice(0, id.lastIndexOf(':'))
    const isType = (x: Symbols | TypeDef): x is TypeDef => 'kind' in x



    function resolveExported(targetFile: string, exportedName: string, hopsLeft: number, visited = new Set<string>()): Symbols | TypeDef | null {
        const visitKey = `${targetFile}::${exportedName}`
        if (visited.has(visitKey)) return null
        visited.add(visitKey)
        const scan = scans.get(targetFile)
        if (!scan) return null

        const localName = scan.exportsMap.get(exportedName)
        if (localName) {
            if (scan.symbols.has(localName)) return scan.symbols.get(localName)!
            if (scan.typeMap.has(localName)) return scan.typeMap.get(localName)!
        }
        if (hopsLeft <= 0) return null
        const redirect = scan.reExports.get(exportedName)
        if (redirect) {
            for (const next of resolveModule(modules, scan.language, targetFile, redirect.sourcePath)) {
                const found = resolveExported(next, redirect.importedName, hopsLeft - 1, visited)
                if (found) return found
            }
        }
        for (const starSource of scan.wildcardReExports) {
            for (const next of resolveModule(modules, scan.language, targetFile, starSource)) {
                const found = resolveExported(next, exportedName, hopsLeft - 1, visited)
                if (found) return found
            }
        }
        return null
    }



    function resolveBinding(scan: FileAnalysis, binding: ImportBinding): { targets: string[], found: Symbols | TypeDef | null, deeper: boolean } {
        const targets = resolveModule(modules, scan.language, scan.filePath, binding.sourcePath)
        let deeper = false
        for (const target of targets) {
            const direct = resolveExported(target, binding.importedName, MAX_TYPE_HOPS)
            if (direct) return { targets, found: direct, deeper }
            const viaBarrel = resolveExported(target, binding.importedName, MAX_CALL_HOPS)
            if (viaBarrel && !isType(viaBarrel)) return { targets, found: viaBarrel, deeper }

            const scan = scans.get(target)
            if (viaBarrel || scan?.reExports.has(binding.importedName) || (scan?.wildcardReExports.length && !scan.exportsMap.has(binding.importedName))) deeper = true
        }
        return { targets, found: null, deeper }
    }


    for (const scan of scans.values()) {
        const unresolved: UnresolvedImport[] = []
        for (const [local, binding] of scan.importsMap) {
            if (binding.isNamespace) {
                const targets = resolveModule(modules, scan.language, scan.filePath, binding.sourcePath)
                for (const t of targets) addFileDep(scan.filePath, t)
                if (!targets.length && isInternalSource(modules, scan.language, binding.sourcePath)) {
                    unresolved.push({ name: local, source: binding.sourcePath, reason: 'file not in index' })
                }
                continue
            }
            const { targets, found, deeper } = resolveBinding(scan, binding)
            if (found) {
                const target = isType(found) ? fileOf(found.id) : found.filePath
                addFileDep(scan.filePath, target)
                if (isType(found)) {
                    typeImportsMap.get(scan.filePath)!.add(found.id)
                    typeUsedByMap.get(found.id)!.add(scan.filePath)
                }
                continue
            }

            const asModule = joinModule(scan.language, binding.sourcePath, binding.importedName)
            const moduleFiles = asModule ? resolveModule(modules, scan.language, scan.filePath, asModule) : []
            if (moduleFiles.length) {
                for (const t of moduleFiles) addFileDep(scan.filePath, t)
                continue
            }
            for (const t of targets) addFileDep(scan.filePath, t)
            unresolved.push({
                name: local,
                source: binding.sourcePath,
                reason: targets.length
                    ? deeper
                        ? `re-exported by ${targets[0]} from a deeper file (not followed: one-hop limit)`
                        : `not defined in ${targets[0]}`
                    : isInternalSource(modules, scan.language, binding.sourcePath) ? 'file not in index' : 'external package',
            })
        }
        for (const source of scan.wildcardImports) {
            const targets = resolveModule(modules, scan.language, scan.filePath, source, scan.language === 'java')
            for (const t of targets) addFileDep(scan.filePath, t)
        }

        for (const source of [...scan.wildcardReExports, ...[...scan.reExports.values()].map((r) => r.sourcePath)]) {
            for (const t of resolveModule(modules, scan.language, scan.filePath, source)) addFileDep(scan.filePath, t)
        }
        if (unresolved.length) unresolvedImports.set(scan.filePath, unresolved)
    }

    function addCallEdge(fromId: string, toId: string) {
        if (!calleesMap.has(fromId) || !callersMap.has(toId)) return
        calleesMap.get(fromId)!.add(toId)
        callersMap.get(toId)!.add(fromId)
        addFileDep(fileOf(fromId), fileOf(toId))
    }




    function resolveLocalCall(scan: FileAnalysis, callerId: string, calleeName: string, isThis: boolean): Symbols | undefined {
        let scope = callerId.slice(scan.filePath.length + 1)
        while (true) {
            const found = scan.symbols.get(`${scope}$${calleeName}`)
            if (found) return found
            const cut = scope.lastIndexOf('$')
            if (cut === -1) break
            scope = scope.slice(0, cut)
        }
        return isThis ? undefined : scan.symbols.get(calleeName)
    }


    const constructorOf = (type: TypeDef): Symbols | undefined => {
        const file = fileOf(type.id)
        const name = type.id.slice(file.length + 1)
        for (const ctor of ['constructor', '__init__', name, 'new']) {
            const sym = symbolTable.get(`${file}:${name}$${ctor}`)
            if (sym) return sym
        }
        return undefined
    }

    const methodOf = (type: TypeDef, method: string) => symbolTable.get(`${type.id}$${method}`)



    const unqualifiedSources = new Map<string, string[]>()
    const unqualifiedFiles = (scan: FileAnalysis): string[] => {
        let list = unqualifiedSources.get(scan.filePath)
        if (list) return list
        list = scan.wildcardImports.flatMap((s) => resolveModule(modules, scan.language, scan.filePath, s, scan.language === 'java'))
        if (scan.language === 'go' || scan.language === 'java') {
            list.push(...(modules.filesByDir.get(path.posix.dirname(scan.filePath)) ?? []).filter((f) => f !== scan.filePath && scans.get(f)?.language === scan.language))
        }
        unqualifiedSources.set(scan.filePath, list)
        return list
    }


    for (const scan of scans.values()) {
        for (const call of scan.rawCalls) {
            const { callerId, objectName, calleeName } = call


            if (objectName === 'this') {
                const local = resolveLocalCall(scan, callerId, calleeName, true)
                if (local) addCallEdge(callerId, local.id)
                continue
            }

            if (objectName) {

                const localType = scan.typeMap.get(objectName)
                if (localType) {
                    const m = methodOf(localType, calleeName)
                    if (m) addCallEdge(callerId, m.id)
                    continue
                }
                const binding = scan.importsMap.get(objectName)
                if (!binding) continue

                let moduleFiles = binding.isNamespace ? resolveModule(modules, scan.language, scan.filePath, binding.sourcePath) : []
                if (!binding.isNamespace) {
                    const { found } = resolveBinding(scan, binding)
                    if (found && isType(found)) {
                        const m = methodOf(found, calleeName)
                        if (m) addCallEdge(callerId, m.id)
                        continue
                    }
                    const asModule = joinModule(scan.language, binding.sourcePath, binding.importedName)
                    if (asModule) moduleFiles = resolveModule(modules, scan.language, scan.filePath, asModule)
                }
                for (const file of moduleFiles) {
                    const resolved = resolveExported(file, calleeName, MAX_CALL_HOPS)
                    if (resolved && !isType(resolved)) { addCallEdge(callerId, resolved.id); break }
                }
                continue
            }


            const localFn = resolveLocalCall(scan, callerId, calleeName, false)
            if (localFn) { addCallEdge(callerId, localFn.id); continue }
            const localType = scan.typeMap.get(calleeName)
            if (localType) {
                const ctor = constructorOf(localType)
                if (ctor) addCallEdge(callerId, ctor.id)
                continue
            }


            const binding = scan.importsMap.get(calleeName)
            if (binding && !binding.isNamespace) {
                const { found } = resolveBinding(scan, binding)
                if (found && !isType(found)) addCallEdge(callerId, found.id)
                else if (found) {
                    const ctor = constructorOf(found)
                    if (ctor) addCallEdge(callerId, ctor.id)
                }
                continue
            }


            for (const file of unqualifiedFiles(scan)) {
                const resolved = resolveExported(file, calleeName, 0)
                if (resolved && !isType(resolved)) { addCallEdge(callerId, resolved.id); break }
            }
        }
    }

    return {
        rootDir,
        fileCount: scans.size,
        files,
        outLinesByFile,
        symbolTable,
        typeTable,
        calleesMap,
        callersMap,
        typeImportsMap,
        typeUsedByMap,
        unresolvedImports,
        fileDeps,
        packages,
    }
}







export function indexDirectory(ctx: AgentContext, relDir: string): CallGraphIndex | undefined {
    const key = toPosix(path.normalize(relDir))
    const absDir = path.resolve(ctx.rootcwd, key)
    const existing = ctx.callGraphs?.[key]
    if (existing) {
        const { graph } = updateCallGraph(ctx.rootcwd, existing)
        ctx.callGraphs![key] = graph
        return graph
    }
    if (!needsCallGraph(absDir)) {
        if (ctx.callGraphs) delete ctx.callGraphs[key]
        return undefined
    }
    const graph = buildCallGraph(ctx.rootcwd, key)
    ctx.callGraphs = { ...(ctx.callGraphs ?? {}), [key]: graph }
    return graph
}



export function refreshStaleGraphs(ctx: AgentContext) {
    if (!ctx.callGraphStale || !ctx.callGraphs) return
    ctx.callGraphStale = false
    for (const [key, graph] of Object.entries(ctx.callGraphs)) {
        const update = updateCallGraph(ctx.rootcwd, graph)
        if (update.graph === graph) continue
        if (update.graph.fileCount < MIN_FILES_FOR_CALL_GRAPH) { delete ctx.callGraphs[key]; continue }
        ctx.callGraphs[key] = update.graph
        console.log(`[indexer] call graph updated for "${key}": +${update.added.length} added, ~${update.modified.length} modified, -${update.removed.length} removed`)
    }
}

export const hasCallGraph = (ctx: AgentContext | undefined): boolean =>
    !!ctx?.callGraphs && Object.keys(ctx.callGraphs).length > 0



export function summarizeGraph(graph: CallGraphIndex): string {
    const prefix = graph.rootDir === '.' ? '' : `${graph.rootDir}/`
    const folders = new Map<string, number>()
    const languages = new Map<string, number>()
    for (const [file, state] of graph.files) {
        languages.set(state.analysis.language, (languages.get(state.analysis.language) ?? 0) + 1)
        const parts = file.slice(prefix.length).split('/').slice(0, -1)
        for (let depth = 1; depth <= Math.min(3, parts.length); depth++) {
            const folder = parts.slice(0, depth).join('/')
            folders.set(folder, (folders.get(folder) ?? 0) + 1)
        }
    }
    const rootFiles = [...graph.outLinesByFile.keys()].filter((f) => !f.slice(prefix.length).includes('/'))
    const lines = [...folders.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([folder, count]) => `${'  '.repeat(folder.split('/').length - 1)}${prefix}${folder}/ (${count} files)`)
    const langs = [...languages.entries()].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')
    return `Code index (tree-sitter call graph + AST outline) of "${graph.rootDir}": ${graph.fileCount} files (${langs}), ` +
        `${graph.symbolTable.size} functions/methods, ${graph.typeTable.size} types/classes (tests, examples and benches are not indexed).\n` +
        `Folders:\n${lines.join('\n')}` +
        (rootFiles.length ? `\nFiles at the root: ${rootFiles.join(', ')}` : '')
}

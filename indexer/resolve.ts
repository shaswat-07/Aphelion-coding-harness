
import path from 'node:path'
import type { LangId } from './languages.js'

export interface WorkspacePackage {
    dir: string
    entries: Record<string, string>
}
export type WorkspacePackages = Record<string, WorkspacePackage>

export interface ModuleIndex {
    knownFiles: Set<string>
    filesByDir: Map<string, string[]>
    packages: WorkspacePackages
    packageNames: string[]
    cache: Map<string, string[]>
}

export function createModuleIndex(files: Iterable<string>, packages: WorkspacePackages = {}): ModuleIndex {
    const knownFiles = new Set(files)
    const filesByDir = new Map<string, string[]>()
    for (const f of knownFiles) {
        const dir = path.posix.dirname(f)
        const list = filesByDir.get(dir)
        if (list) list.push(f)
        else filesByDir.set(dir, [f])
    }
    const packageNames = Object.keys(packages).sort((a, b) => b.length - a.length)
    return { knownFiles, filesByDir, packages, packageNames, cache: new Map() }
}


function firstTarget(value: unknown): string | undefined {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) { for (const v of value) { const t = firstTarget(v); if (t) return t } return undefined }
    if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        for (const key of ['source', 'development', 'import', 'default', 'types', 'require', 'node']) {
            const t = firstTarget(obj[key])
            if (t) return t
        }
        for (const v of Object.values(obj)) { const t = firstTarget(v); if (t) return t }
    }
    return undefined
}


export function readWorkspacePackage(pkgJson: any, dir: string): [string, WorkspacePackage] | undefined {
    if (!pkgJson || typeof pkgJson.name !== 'string') return undefined
    const entries: Record<string, string> = {}
    const exp = pkgJson.exports
    if (typeof exp === 'string' || Array.isArray(exp)) {
        const t = firstTarget(exp)
        if (t) entries['.'] = t
    } else if (exp && typeof exp === 'object') {
        const keys = Object.keys(exp)
        if (keys.some((k) => k.startsWith('.'))) {
            for (const k of keys) { const t = firstTarget(exp[k]); if (t) entries[k] = t }
        } else {
            const t = firstTarget(exp)
            if (t) entries['.'] = t
        }
    }
    if (!entries['.']) {
        const main = pkgJson.source ?? pkgJson.module ?? pkgJson.main ?? pkgJson.types
        if (typeof main === 'string') entries['.'] = main
    }
    return [pkgJson.name, { dir, entries }]
}

const JS_EXTS = ['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs']


function jsCandidates(base: string): string[] {
    const withoutExt = base.replace(/\.d\.ts$/, '').replace(/\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/, '')

    const asSource = withoutExt.replace(/(^|\/)(dist|build|lib|out)(\/|$)/, '$1src$3')
    const bases = [...new Set([withoutExt, asSource])]
    return [base, ...bases.flatMap((b) => JS_EXTS.map((e) => `${b}.${e}`)), ...bases.flatMap((b) => JS_EXTS.map((e) => `${b}/index.${e}`))]
}


function resolveWorkspacePackage(index: ModuleIndex, source: string): string[] {
    const name = index.packageNames.find((n) => source === n || source.startsWith(`${n}/`))
    if (!name) return []
    const pkg = index.packages[name]!
    const sub = source === name ? '.' : `./${source.slice(name.length + 1)}`
    const candidates: string[] = []
    const exact = pkg.entries[sub]
    if (exact) candidates.push(...jsCandidates(path.posix.join(pkg.dir, exact)))

    for (const [key, target] of Object.entries(pkg.entries)) {
        if (!key.includes('*')) continue
        const [pre, post] = key.split('*') as [string, string]
        if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
            const star = sub.slice(pre.length, sub.length - post.length)
            candidates.push(...jsCandidates(path.posix.join(pkg.dir, target.replace('*', star))))
        }
    }
    const rest = sub === '.' ? 'index' : sub.slice(2)
    candidates.push(...jsCandidates(path.posix.join(pkg.dir, 'src', rest)), ...jsCandidates(path.posix.join(pkg.dir, rest)))
    return firstKnown(index, candidates)
}

function firstKnown(index: ModuleIndex, candidates: string[]): string[] {
    for (const c of candidates) if (index.knownFiles.has(c)) return [c]
    return []
}



function bySuffix(index: ModuleIndex, suffixes: string[]): string[] {
    for (const suffix of suffixes) {
        let best: string | undefined
        for (const f of index.knownFiles) {
            if ((f === suffix || f.endsWith(`/${suffix}`)) && (!best || f.length < best.length)) best = f
        }
        if (best) return [best]
    }
    return []
}

function dirBySuffix(index: ModuleIndex, suffix: string): string[] {
    let best: string | undefined
    for (const dir of index.filesByDir.keys()) {
        if ((dir === suffix || dir.endsWith(`/${suffix}`)) && (!best || dir.length < best.length)) best = dir
    }
    return best ? index.filesByDir.get(best)! : []
}

function resolveJs(index: ModuleIndex, fromFile: string, source: string): string[] {
    if (!source.startsWith('.')) return resolveWorkspacePackage(index, source)
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), source))
    const withoutExt = base.replace(/\.(js|jsx|mjs|cjs)$/, '')
    return firstKnown(index, [base, ...JS_EXTS.map((e) => `${withoutExt}.${e}`), ...JS_EXTS.map((e) => `${base}/index.${e}`)])
}


export const isWorkspacePackage = (index: ModuleIndex, source: string) =>
    index.packageNames.some((n) => source === n || source.startsWith(`${n}/`))


function resolvePython(index: ModuleIndex, fromFile: string, source: string): string[] {
    const dots = source.match(/^\.*/)![0].length
    const rest = source.slice(dots).split('.').filter(Boolean).join('/')
    if (dots) {
        let dir = path.posix.dirname(fromFile)
        for (let i = 1; i < dots; i++) dir = path.posix.dirname(dir)
        const base = rest ? path.posix.join(dir, rest) : dir
        return firstKnown(index, [`${base}.py`, `${base}/__init__.py`])
    }
    if (!rest) return []
    return bySuffix(index, [`${rest}.py`, `${rest}/__init__.py`])
}


function resolveGo(index: ModuleIndex, source: string): string[] {
    const parts = source.split('/')
    if (!parts[0]!.includes('.') && parts.length === 1) return []
    for (let take = Math.min(parts.length, 4); take >= 1; take--) {
        const files = dirBySuffix(index, parts.slice(-take).join('/'))
        if (files.length) return files.filter((f) => f.endsWith('.go'))
    }
    return []
}


function resolveRust(index: ModuleIndex, fromFile: string, source: string): string[] {
    const parts = source.split('::').filter(Boolean)
    if (!parts.length) return []
    let dir: string
    const srcAt = fromFile.lastIndexOf('/src/')
    const crateSrc = srcAt === -1 ? path.posix.dirname(fromFile) : fromFile.slice(0, srcAt + 4)

    const ownDir = /(mod|lib|main)\.rs$/.test(fromFile) ? path.posix.dirname(fromFile) : fromFile.replace(/\.rs$/, '')
    if (parts[0] === 'crate') { dir = crateSrc; parts.shift() }
    else if (parts[0] === 'self') { dir = ownDir; parts.shift() }
    else if (parts[0] === 'super') {
        dir = ownDir
        while (parts[0] === 'super') { dir = path.posix.dirname(dir); parts.shift() }
    } else return []
    if (!parts.length) return firstKnown(index, [`${dir}.rs`, `${dir}/mod.rs`, `${dir}/lib.rs`, `${dir}/main.rs`])
    const base = path.posix.join(dir, ...parts)
    return firstKnown(index, [`${base}.rs`, `${base}/mod.rs`])
}


function resolveJava(index: ModuleIndex, source: string, isPackage: boolean): string[] {
    const rel = source.split('.').join('/')
    if (isPackage) return dirBySuffix(index, rel).filter((f) => f.endsWith('.java'))
    return bySuffix(index, [`${rel}.java`])
}


function resolveRelativeOrSuffix(index: ModuleIndex, fromFile: string, source: string, exts: string[]): string[] {
    const clean = source.replace(/^\.\//, '')
    const local = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), source))
    const candidates = [local, ...exts.map((e) => `${local}.${e}`)]
    const found = firstKnown(index, candidates)
    if (found.length || source.startsWith('.')) return found
    return bySuffix(index, [clean, ...exts.map((e) => `${clean}.${e}`)])
}


export function resolveModule(index: ModuleIndex, lang: LangId, fromFile: string, source: string, isPackage = false): string[] {
    const key = `${lang}|${isPackage ? 'p' : ''}|${source.startsWith('.') || lang === 'rust' || lang === 'c' || lang === 'cpp' || lang === 'ruby' ? path.posix.dirname(fromFile) : ''}|${source}`
    const hit = index.cache.get(key)
    if (hit) return hit
    let files: string[]
    switch (lang) {
        case 'typescript': case 'tsx': case 'javascript': files = resolveJs(index, fromFile, source); break
        case 'python': files = resolvePython(index, fromFile, source); break
        case 'go': files = resolveGo(index, source); break
        case 'rust': files = resolveRust(index, fromFile, source); break
        case 'java': files = resolveJava(index, source, isPackage); break
        case 'c': case 'cpp': files = resolveRelativeOrSuffix(index, fromFile, source, []); break
        case 'ruby': files = resolveRelativeOrSuffix(index, fromFile, source, ['rb']); break
    }

    if (lang !== 'rust') index.cache.set(key, files)
    return files
}


export const joinModule = (lang: LangId, source: string, name: string): string | undefined => {
    if (lang === 'python') return source.endsWith('.') ? `${source}${name}` : `${source}.${name}`
    if (lang === 'rust') return source ? `${source}::${name}` : name
    if (lang === 'java') return source ? `${source}.${name}` : name
    return undefined
}

import { readdir, access } from 'node:fs/promises'
import { join } from 'node:path'
import path from 'node:path'
import type { AgentContext } from '../agent/types.js'


export async function findFiles(directory: string, fileName: string): Promise<string[]> {
    const results: string[] = []
    const ignoreDirs = new Set(['node_modules', '.git', '.next', 'dist', 'build'])
    const needle = fileName.toLowerCase()

    async function searchFiles(currentDir: string) {
        const files = await readdir(currentDir, { withFileTypes: true })
        for (const file of files) {
            const fullPath = join(currentDir, file.name)
            if (file.isDirectory()) {
                if (ignoreDirs.has(file.name)) continue
                await searchFiles(fullPath)
            } else if (file.isFile() && file.name.toLowerCase().includes(needle)) {
                results.push(fullPath)
            }
        }
    }

    await searchFiles(directory)
    return results
}


function activeCloneRoot(ctx: AgentContext): string | undefined {
    const repoPath = (ctx as AgentContext & { repoPath?: string }).repoPath
    if (!repoPath) return undefined
    const relativePath = path.relative(ctx.rootcwd, repoPath)
    if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) return undefined
    return relativePath.split(path.sep).join('/')
}


export function normalizeToolPath(inputPath: string, ctx: AgentContext): string {
    let p = inputPath.trim().replace(/\\/g, '/')
    if (path.isAbsolute(p)) {
        const rel = path.relative(ctx.rootcwd, p).split(path.sep).join('/')
        if (!rel.startsWith('..')) p = rel || '.'
    }
    p = p.replace(/^(\.\/)+/, '')
    const clone = activeCloneRoot(ctx)
    if (clone && p !== clone && !p.startsWith(`${clone}/`)) {
        p = p.replace(/^(\.\.\/)+/, '').replace(/^\/+/, '')
        return p === '' || p === '.' ? clone : `${clone}/${p}`
    }
    return p === '' ? '.' : p
}


export function resolveWorkspacePath(inputPath: string, ctx: AgentContext){
    const root= ctx?.rootcwd
    const configPath= path.resolve(root, normalizeToolPath(inputPath, ctx))

    const relativePath= path.relative(root, configPath)


    if(relativePath.startsWith('..') || path.isAbsolute(relativePath)){
        throw new Error(`Path "${inputPath}" is outside workspace root (${root})`);
    }
    return configPath
}


export function forgetRead(ctx: AgentContext, fullPath: string){
    const i = ctx.filesRead.indexOf(fullPath)
    if (i !== -1) ctx.filesRead.splice(i, 1)
}


const addOnce = (list: string[], fullPath: string) => { if (!list.includes(fullPath)) list.push(fullPath) }
const removeFrom = (list: string[], fullPath: string) => {
    const i = list.indexOf(fullPath)
    if (i !== -1) list.splice(i, 1)
}

export async function fileExists(fullPath: string){
    try { await access(fullPath); return true } catch { return false }
}

export function markCreated(ctx: AgentContext, fullPath: string){

    if (ctx.filesDeleted.includes(fullPath)) {
        removeFrom(ctx.filesDeleted, fullPath)
        addOnce(ctx.filesModified, fullPath)
        return
    }
    addOnce(ctx.filesCreated, fullPath)
}

export function markModified(ctx: AgentContext, fullPath: string){

    if (ctx.filesCreated.includes(fullPath)) return
    addOnce(ctx.filesModified, fullPath)
}

export function markDeleted(ctx: AgentContext, fullPath: string){
    removeFrom(ctx.filesModified, fullPath)

    if (ctx.filesCreated.includes(fullPath)) {
        removeFrom(ctx.filesCreated, fullPath)
        return
    }
    addOnce(ctx.filesDeleted, fullPath)
}

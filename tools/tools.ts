import { tool } from 'langchain'
import { readFile, writeFile, unlink, mkdir, mkdtemp } from 'node:fs/promises'
import { dirname } from 'node:path'
import { readFileSchema,
    writeFileSchema,
    editFileSchema,
    searchFileSchema,
    deleteFileSchema,
    terminalSchema,
    cloneRepoSchema,
    grepSearchSchema } from './schema.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Runtime } from './types.js'
import fs from 'node:fs'
import { READ_FILE_DESCRIPTION,
    WRITE_FILE_DESCRIPTION,
    EDIT_FILE_DESCRIPTION,
    SEARCH_FILE_DESCRIPTION,
    DELETE_FILE_DESCRIPTION,
    TERMINAL_DESCRIPTION,
    GREP_SEARCH_DESCRIPTION,
    CLONE_REPO_DESCRIPTION,
} from '../agent/prompts.js'
import { errorMessage, formatOutput, truncate, ALREADY_READ_MARKER, MAX_OUTPUT_CHARS } from './output.js'
import { findFiles, resolveWorkspacePath, forgetRead, fileExists, markCreated, markModified, markDeleted } from './fileHelpers.js'
import { runDockerCommand } from './sandbox.js'
import path from 'node:path';
import readline from 'node:readline'
import { readdir, access } from 'node:fs/promises'
import { stdout } from 'node:process'
import { AgentContext } from '../agent/types.js'
import type { GithubResearchContext } from './types.js'


const execFileAsync = promisify(execFile)


const IGNORE_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build']);
const MAX_FILES = 200;

const MAX_SUBAGENT_LISTING = 60;
export async function listFile(directory: string, rootcwd: string, result: string[] = []):Promise<string[]>{
    if (result.length >= MAX_FILES) return result;

    const entries= await readdir(directory,{withFileTypes: true})
    for (const entry of entries){
        if (result.length >= MAX_FILES) break;

        const actualPath= path.join(directory,entry.name)
        if(entry.isDirectory()){
            if (IGNORE_DIRS.has(entry.name)) continue;
            await listFile(actualPath, rootcwd, result)
        }else{
            result.push(path.relative(rootcwd, actualPath))
        }
    }return result
}


const parseRanges = (ranges: string | undefined): [number, number][] =>
    (ranges ?? '').split(',').filter(Boolean).map((r) => r.split('-').map(Number) as [number, number])
const lineWasRead = (read: [number, number][], n: number) => read.some(([from, to]) => n >= from && n <= to)


function isRangeRead(read: [number, number][], start: number, end: number){
    for (let n = start; n <= end; n++) if (!lineWasRead(read, n)) return false
    return true
}


async function readLines(fullPath: string, start: number, end: number, skip: [number, number][]): Promise<string> {
    const stream = fs.createReadStream(fullPath, { encoding: 'utf-8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    const out: string[] = []
    let n = 0, skipFrom = 0
    const flushSkip = (to: number) => { if (skipFrom) { out.push(`[lines ${skipFrom}-${to} already read above, not repeated]`); skipFrom = 0 } }
    try {
        for await (const line of rl) {
            n++
            if (n < start) continue
            if (n > end) break
            if (lineWasRead(skip, n)) { if (!skipFrom) skipFrom = n; continue }
            flushSkip(n - 1)
            out.push(`${n} | ${line}`)
        }
        flushSkip(n > end ? end : n)
    } finally {
        rl.close()
        stream.destroy()
    }
    return out.join('\n')
}


const CONFIG_READ_CHARS = 6_000
const CONFIG_OR_DOC = /\.(toml|json|jsonc|ya?ml|lock|cfg|ini|conf|txt|md|mdx|rst)$|(^|\/)(Dockerfile|Makefile|justfile|uv\.lock|poetry\.lock)$/i
const isConfigOrDoc = (p: string) => CONFIG_OR_DOC.test(p)

function configHead(ctx: AgentContext, fullPath: string, shownPath: string, text: string, multi: boolean): string {
    const lines = text.split('\n')
    const out: string[] = []
    let size = 0
    for (const [i, line] of lines.entries()) {
        const row = `${i + 1} | ${line}`
        if (size + row.length + 1 > CONFIG_READ_CHARS) break
        out.push(row); size += row.length + 1
    }

    const partialReads = (ctx as { partialReads?: Record<string, string> }).partialReads
    if (partialReads) partialReads[fullPath] = partialReads[fullPath] ? `${partialReads[fullPath]},1-${out.length}` : `1-${out.length}`
    const body = `${out.join('\n')}\n[config/doc file: ${lines.length} lines, showing 1-${out.length}. Do NOT read the rest whole: ` +
        `grep_search this file for the exact key or section you need (e.g. "[project.scripts]", "dependencies", "## Features"), ` +
        `or read_user_file with startLine/endLine around a grep hit.]`
    return multi ? `===== ${shownPath} =====\n${body}` : body
}




const MAX_FULL_READ_CHARS = 40_000
const MAX_OUTLINE_IN_READ_CHARS = 6_000

function bigFileRead(ctx: AgentContext, fullPath: string, shownPath: string, text: string, multi: boolean): string {
    const lines = text.split('\n')
    const out: string[] = []
    let size = 0, n = 0
    for (const line of lines) {
        const row = `${n + 1} | ${line}`
        if (size + row.length + 1 > MAX_FULL_READ_CHARS) break
        out.push(row); size += row.length + 1; n++
    }
    const rel = path.relative(ctx.rootcwd, fullPath).split(path.sep).join('/')
    const outline = Object.values(ctx.callGraphs ?? {}).map((g) => g.outLinesByFile.get(rel)).find(Boolean)
    const outlineText = outline
        ? `\nOutline of the whole file (functions/types with line ranges):\n${outline.length > MAX_OUTLINE_IN_READ_CHARS ? `${outline.slice(0, MAX_OUTLINE_IN_READ_CHARS)}\n...(outline cut)` : outline}`
        : ''
    const body = `${out.join('\n')}\n[file is ${text.length} chars / ${lines.length} lines; showing lines 1-${n} (the ${MAX_FULL_READ_CHARS}-char cap for whole-file reads). ` +
        `Get the rest with read_user_file startLine/endLine${outline ? ' or read_symbol "' + rel + ':<name>"' : ''}, only the parts you need.]${outlineText}`
    return multi ? `===== ${shownPath} =====\n${body}` : body
}

export const readFileTool = tool(
    async ({ files }, config: Runtime) => {
        const ctx = config.context;
        const DEFAULT_MAX_LINES = 250;
        const data= await Promise.all(
            [...files].map(async(file)=>{
                const {path,startLine,endLine}= file

                try{

                    const fullPath = resolveWorkspacePath(path, ctx);
                    if (ctx.filesRead.includes(fullPath)) {
                        return `File "${path}" ${ALREADY_READ_MARKER} and has not been modified since. Refer to its contents above in the message history.`;
                    }
                    let response;
                    if(startLine || endLine){
                        const start = Math.max(1, startLine ?? 1);
                        const targetEnd = endLine ? Math.max(start, endLine) : start + DEFAULT_MAX_LINES - 1;
                        const range = `${start}-${targetEnd}`

                        const partialReads = 'partialReads' in ctx ? ctx.partialReads : undefined
                        const alreadyRead = parseRanges(partialReads?.[fullPath])

                        if (partialReads && isRangeRead(alreadyRead, start, targetEnd)) {
                            return `Lines ${range} of "${path}" ${ALREADY_READ_MARKER}. Refer to them above in the message history.`;
                        }
                        response = await readLines(fullPath, start, targetEnd, alreadyRead)

                        if (partialReads) partialReads[fullPath] = partialReads[fullPath] ? `${partialReads[fullPath]},${range}` : range
                    } else if ('partialReads' in ctx && isConfigOrDoc(fullPath)) {

                        const text = await readFile(fullPath, 'utf-8')
                        if (text.length <= CONFIG_READ_CHARS) { response = text; ctx.filesRead.push(fullPath) }
                        else if (ctx.partialReads[fullPath]) return `"${path}" is a long config/doc file whose head you already read. grep_search it for the exact key or section you need instead of reading it whole.`
                        else return configHead(ctx, fullPath, path, text, files.length > 1)
                    } else if ('partialReads' in ctx && ctx.partialReads[fullPath]) {

                        response = await readLines(fullPath, 1, Infinity, parseRanges(ctx.partialReads[fullPath]))
                        ctx.filesRead.push(fullPath);
                    } else if (!('partialReads' in ctx)) {

                        response = await readFile(fullPath, 'utf-8')

                        ctx.filesRead.push(fullPath);
                        if (response.length > MAX_FULL_READ_CHARS) return bigFileRead(ctx, fullPath, path, response, files.length > 1)
                    } else {
                        response= await readFile(fullPath,'utf-8')

                        ctx.filesRead.push(fullPath);
                    }
                    return files.length === 1 ? response : `===== ${path} =====\n${response}`
                }catch (err) {
                    return `Error reading ${path}: ${errorMessage(err)}`
                }
            })
        )

        return data.join('\n\n')
    },
    {
        name: 'read_user_file',
        description: READ_FILE_DESCRIPTION,
        schema: readFileSchema,
    }
)


export const writeFileTool = tool(
    async ({ write }, config: Runtime) => {
        const ctx = config.context

        const duplicate = write.find(({ path }, i) => write.findIndex((w) => w.path === path) !== i)
        if (duplicate) return `Error: "${duplicate.path}" appears more than once. Write each file only once per call.`

        const data = await Promise.all(
            write.map(async ({ path, content }) => {
                try {
                    const fullPath = resolveWorkspacePath(path, ctx)
                    const existed = await fileExists(fullPath)
                    await mkdir(dirname(fullPath), { recursive: true })
                    await writeFile(fullPath, content, 'utf8')
                    forgetRead(ctx, fullPath)
                    if (existed) markModified(ctx, fullPath)
                    else markCreated(ctx, fullPath)
                    return `Wrote ${content.length} characters to ${path}`
                } catch (err) {
                    return `Error writing ${path}: ${errorMessage(err)}`
                }
            })
        )
        return data.join('\n')
    },
    {
        name: 'write_user_file',
        description: WRITE_FILE_DESCRIPTION,
        schema: writeFileSchema,
    }
)


export const editFileTool = tool(
    async ({ edits }, config: Runtime) => {

        const ctx = config.context

        const byFile = new Map<string, number[]>()
        edits.forEach(({ path }, i) => {
            byFile.set(path, [...(byFile.get(path) ?? []), i])

        })

        const data= await Promise.all(
            [...byFile].map(async([path, indexes])=>{
                try {
                    const fullPath = resolveWorkspacePath(path, ctx)
                    let text = await readFile(fullPath, 'utf8')
                    for (const i of indexes) {

                        const old_string = edits[i].old_string
                        const count = text.split(old_string).length - 1

                        if (count === 0) return `Error: old_string #${i + 1} was not found in ${path}. Read the file and copy the text exactly. No edits were applied to ${path}.`
                        if (count > 1) return `Error: old_string #${i + 1} appears ${count} times in ${path}. Include more surrounding lines so it is unique. No edits were applied to ${path}.`

                        text = text.replace(old_string, () => edits[i].new_string)
                    }
                    await writeFile(fullPath, text, 'utf8')
                    forgetRead(ctx, fullPath)
                    markModified(ctx, fullPath)
                    return `Edited ${path}`
                } catch (err) {
                    return `Error editing ${path}: ${errorMessage(err)}`
                }
            })
        )
        return data.join('\n')
    },
    {
        name: 'edit_user_file',
        description: EDIT_FILE_DESCRIPTION,
        schema: editFileSchema,
    }
)


export const searchFileTool = tool(
    async ({ directory = '.', fileName }, config: Runtime) => {
        const ctx = config.context;

        try {
            const targetDir = resolveWorkspacePath(directory, ctx);
            if (fileName) {
                const matches = await findFiles(targetDir, fileName);
                if (matches.length === 0) return `No files matching "${fileName}" found in ${directory}`;

                return matches.map((m) => path.relative(ctx.rootcwd, m)).join('\n');
            }
            const mapped = 'partialReads' in ctx ? Object.keys(ctx.repoMaps ?? {}) : []
            const relDir = path.relative(ctx.rootcwd, targetDir).split(path.sep).join('/')
            if (mapped.some((root) => relDir === root || root.startsWith(`${relDir}/`) || relDir === '' || relDir === '.')) {
                return `Not listed: "${directory}" is the root of an indexed clone (or above it). The REPO MAP in your system prompt already ` +
                    `has its folder tree with file counts. Use get_file_outline on a specific folder or file, or search_user_file with a fileName.`
            }

            const files = await listFile(targetDir, ctx.rootcwd);
            if (mapped.some((root) => relDir.startsWith(`${root}/`)) && files.length > MAX_SUBAGENT_LISTING) {
                return files.slice(0, MAX_SUBAGENT_LISTING).join('\n') +
                    `\n...[${files.length - MAX_SUBAGENT_LISTING}+ more not listed; use get_file_outline on a narrower folder or search_user_file with a fileName]`
            }
            if (files.length === 0) return `No files found in ${directory}`;
            const capped = files.length >= MAX_FILES ? `\n...[stopped at ${MAX_FILES} files; pass a deeper directory]` : ''
            return files.join('\n') + capped;
        } catch (err) {
            return `Error searching ${directory}: ${errorMessage(err)}`;
        }
    },
    {
        name: 'search_user_file',
        description: SEARCH_FILE_DESCRIPTION,
        schema: searchFileSchema,
    }
);


export const deleteFileTool = tool(
    async ({ path }, config: Runtime) => {
        try {
            const fullPath = resolveWorkspacePath(path, config.context)
            await unlink(fullPath)
            forgetRead(config.context, fullPath)
            markDeleted(config.context, fullPath)
            return `Deleted ${path}`
        } catch (err) {
            return `Error deleting ${path}: ${errorMessage(err)}`
        }
    },
    {
        name: 'delete_user_file',
        description: DELETE_FILE_DESCRIPTION,
        schema: deleteFileSchema,
    }
)

export const grepSearchTool = tool(
    async ({ greps }, config: Runtime) => {
        const ctx = config.context
        const data = await Promise.all(
            greps.map(async grep=>{
                const {query,path:searchPath}= grep
                const header = greps.length === 1 ? '' : `===== ${query}${searchPath ? ` in ${searchPath}` : ''} =====\n`
                try {
                    const target = resolveWorkspacePath(searchPath ?? '.', ctx)
                    const relTarget = path.relative(ctx.rootcwd, target) || '.'
                    const { stdout } = await execFileAsync('rg', [
                        '--line-number', '--with-filename', '--no-heading', '--color=never',
                        '--smart-case',
                        '--max-count=20',
                        '--glob=!node_modules', '--glob=!dist', '--glob=!build',
                        '-e', query,
                        relTarget,
                    ], {
                        cwd: ctx.rootcwd,
                        signal: ctx.abortController.signal,
                        timeout: 15_000,
                        maxBuffer: 10 * 1024 * 1024,
                    })

                    return header + (truncate(stdout.trim(), Math.floor(MAX_OUTPUT_CHARS / greps.length)) || 'No matches found.')
                } catch (err) {
                    const e = err as { code?: number | string; killed?: boolean; stderr?: string }
                    if (e.code === 1) return header + 'No matches found.'
                    if (e.code === 'ENOENT') return header + 'Error: ripgrep (rg) is not installed or not in PATH.'
                    if (e.killed) return header + 'Error: grep search timed out after 15000ms. Narrow the path or the query.'
                    return header + `Error running ripgrep: ${e.stderr?.trim() || errorMessage(err)}`
                }
            })
        )

        return data.join('\n\n')
    },
    {
        name: 'grep_search',
        description: GREP_SEARCH_DESCRIPTION,
        schema: grepSearchSchema,
    }
)


export const terminalTool = tool(
    async ({ commands, cwd, timeoutMs }, config: Runtime) => {
        const signal= config.context.abortController.signal
        const data= await Promise.all(
            commands.map(async(command)=>{
                const header = commands.length === 1 ? '' : `===== ${command} =====\n`
                try {
                    const { stdout, stderr } = await runDockerCommand({
                        command,
                        workspaceRoot: config.context.rootcwd,
                        cwd: resolveWorkspacePath(cwd ?? '.', config.context),
                        signal,
                        timeoutMs,
                    })
                    return header + formatOutput(0, stdout, stderr)

                } catch (err) {

                    const e = err as { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string; message?: string }
                    if (e.killed) return header + `Error: command timed out after ${timeoutMs}ms and was killed.\n` + formatOutput(e.signal ?? 'killed', e.stdout ?? '', e.stderr ?? '')
                    if (e.stdout === undefined && e.stderr === undefined) return header + `Error running command: ${errorMessage(err)}`
                    return header + formatOutput(e.code ?? 1, e.stdout ?? '', e.stderr ?? '')
                }
            })
        )

        return data.join('\n\n')
    },
    {
        name: 'run_terminal_command',
        description: TERMINAL_DESCRIPTION,
        schema: terminalSchema,
    }
)


export const cloneRepoTool= tool(
    async({ repolink, timeoutMs }, config: Runtime)=>{
        const ctx = config.context
        const match = repolink.trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/)
        if (!match) return `Error: "${repolink}" is not a GitHub repo link like https://github.com/owner/repo`
        const [, owner, repo] = match
        const canonicalRepoLink = `https://github.com/${owner}/${repo}`
        const researchContext = ctx as GithubResearchContext

        try{
            if (researchContext.repoLink === canonicalRepoLink && researchContext.repoPath && await fileExists(researchContext.repoPath)) {
                const relativeRepoPath = path.relative(ctx.rootcwd, researchContext.repoPath).split(path.sep).join('/')
                return `Repository already cloned. Clone path: ${relativeRepoPath}. Use this returned path only with read_user_file, grep_search, search_user_file, and the code index tools.`
            }
            const cloneParent = await mkdtemp(path.join(ctx.rootcwd, '.assistant-repo-'))
            const repoDir = path.join(cloneParent, `${owner}__${repo}`)
            const relativeRepoPath = path.relative(ctx.rootcwd, repoDir).split(path.sep).join('/')

            await execFileAsync('git', ['clone', '--depth', '1', `https://github.com/${owner}/${repo}.git`, repoDir], {
                signal: ctx.abortController.signal,
                timeout: timeoutMs,
                maxBuffer: 10 * 1024 * 1024,
            })
            researchContext.repoLink = canonicalRepoLink
            researchContext.repoPath = repoDir
            return `Repository cloned successfully. Clone path: ${relativeRepoPath} (absolute: ${repoDir}). Use this returned path only with read_user_file, grep_search, search_user_file, and the code index tools.`
        }
        catch (err) {

            const e = err as { code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string }
            if (e.killed) return `Error: git clone timed out after ${timeoutMs}ms and was killed.\n` + formatOutput(e.signal ?? 'killed', e.stdout ?? '', e.stderr ?? '')
            if (e.stdout === undefined && e.stderr === undefined) return `Error cloning ${repolink}: ${errorMessage(err)}`
            return formatOutput(e.code ?? 1, e.stdout ?? '', e.stderr ?? '')
        }
    },
    {
        name:'clone_git_repo',
        description: CLONE_REPO_DESCRIPTION,
        schema: cloneRepoSchema
    }
)

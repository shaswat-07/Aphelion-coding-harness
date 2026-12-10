
import { z } from 'zod/v4'








export const readFileSchema = z.object({
    files: z
        .array(
            z.object({
                path: z.string().describe("Relative path to the file"),
                startLine: z
                    .number()
                    .int()
                    .min(1)
                    .optional()
                    .describe("1-based starting line number (defaults to 1)"),
                endLine: z
                    .number()
                    .int()
                    .min(1)
                    .optional()
                    .describe("1-based inclusive ending line number (defaults to startLine + 250)")
            })
        )
        .min(1)
        .describe("Files to read, with optional 1-based line ranges")
});

export const writeFileSchema = z.object({
    write: z.array(z.object({
        path: z.string().describe('Path of the file to create or overwrite'),
        content: z.string().describe('The complete new contents of the file'),
    }))
    .min(1)
    .describe('List of files to write. Each file must be its own separate object in this array.'),
})


export const editFileSchema = z.object({
    edits: z
        .array(
            z.object({
                path: z.string().describe("Relative path to the file to edit"),
                old_string: z.string().describe("Exact existing code snippet to replace (must be unique in the file)"),
                new_string: z.string().describe("Replacement code snippet")
            })
        )
        .min(1)
        .describe("List of individual search-and-replace edits. Each distinct code block must be its own separate object in this array.")
});

export const searchFileSchema = z.object({
    directory: z.string().optional().describe('Directory to search or list, relative to the workspace root, e.g. the folder returned by clone_git_repo. Defaults to the workspace root'),
    fileName: z.string().optional().describe('Full or partial file name to look for, e.g. "agent" or "tools.ts". Omit it to list every file in the directory instead'),
})

export const deleteFileSchema = z.object({
    path: z.string().describe('Path of the file to delete'),
})

export const terminalSchema = z.object({
    commands: z.array(z.string().min(1).describe('The shell command to run, e.g. "ls -la" or "npm test"')),
    cwd: z.string().optional().describe('Working directory to run in; defaults to the current working directory'),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000).describe('Kill the command after this many milliseconds (default 60000)'),
})


export const researchQuerySchema = z.object({
    query: z.string().describe('Self-contained research question for the subagent; it cannot see this conversation'),
})

export const cloneRepoSchema = z.object({
    repolink: z.string().describe('HTTPS link of the GitHub repo, e.g. the html_url from github_search_repositories ("https://github.com/owner/repo")'),
    timeoutMs: z.number().int().positive().max(600_000).default(120_000).describe('Give up on the clone after this many milliseconds (default 120000)'),
})

export const grepSearchSchema = z.object({
    greps: z.array(z.object({
        query: z.string().min(1).describe('Text or regex (ripgrep syntax) to search for, e.g. "createAgent" or "function \\w+Tool". Case-insensitive unless it contains an uppercase letter'),
        path: z.string().optional().describe('File or directory to search, relative to the workspace root, e.g. the folder returned by clone_git_repo. Defaults to the whole workspace'),
    }))
    .min(1)
    .describe('Every search you need, each one its own { query, path? } object. All of them run at once in this single call'),
})

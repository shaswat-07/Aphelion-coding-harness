
export const MAX_OUTPUT_CHARS = 20_000

export const ALREADY_READ_MARKER = 'was already read earlier in this conversation'

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))


export const truncate = (text: string, maxChars = MAX_OUTPUT_CHARS) =>
    text.length > maxChars ? text.slice(0, maxChars) + `\n...[truncated ${text.length - maxChars} chars]` : text

export const formatOutput = (exitCode: number | string, stdout: string, stderr: string) =>
    `Exit code: ${exitCode}\n` +
    `stdout:\n${truncate(stdout.trimEnd()) || '(empty)'}\n` +
    `stderr:\n${truncate(stderr.trimEnd()) || '(empty)'}`

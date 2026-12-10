

export const GET_FILE_OUTLINE_DESCRIPTION =
    'Get the compact outline of indexed files without reading them: every function (with its signature), ' +
    'nested function, interface/type and class, each with its line range, e.g. "async function load(path: string) (12-40)". ' +
    'Pass a folder to outline every indexed file inside it. Put every path in ONE call. ' +
    'Use this FIRST to understand a file or folder; it costs a fraction of read_user_file. ' +
    'Then read only the parts you need with read_symbol or read_user_file with startLine/endLine.'

export const GET_SYMBOL_RELATION_DESCRIPTION =
    'Show how functions and types connect across the indexed code: for a function, who calls it (callers) and what it calls (callees); ' +
    'for an interface/type, which files import it. Every entry has its file path and line range. ' +
    'Use it to trace a flow, find every place a change would affect, or find where a function is used before editing it, ' +
    'instead of many grep_search calls. Only ONE hop is returned (direct callers/callees); ask for the next symbol directly if needed. Put every symbol in ONE call. ' +
    'Only static calls are tracked: direct calls, imported functions and namespace calls (ns.fn()). ' +
    'Class methods, callbacks passed around and dynamic calls are not, so confirm with grep_search when the result looks incomplete.'

export const READ_SYMBOL_DESCRIPTION =
    'Read the exact source of functions or types by name, with line numbers (same "N | code" format as read_user_file), ' +
    'without reading the whole file. Use ids from get_file_outline / get_symbol_relation ("path/file.ts:name"); ' +
    'a bare name returns every match. Put every symbol in ONE call. ' +
    'Before edit_user_file, the returned lines are enough as old_string context for that function.'



export const callGraphSystemPrompt = (roots: string[]) => `
Code index: a tree-sitter call graph is built for ${roots.map((r) => `"${r}"`).join(', ')}. Its REPO MAP follows below:
a folder tree of the whole repo and the highest-ranked functions/methods/types across ALL files (symbol-level PageRank,
boosted by your query), with signatures and line ranges. It is budgeted, so it lists the core, not everything.
- Start from the repo map: it tells you which symbols matter and where. Read them with read_symbol instead of re-outlining.
- For more, use get_file_outline -> get_symbol_relation -> read_symbol before grep_search/read_user_file. Read only the symbols you need.
- Paths and ids are relative to the workspace root and include the actual clone prefix returned by clone_git_repo.
- Methods are "Class$method". Indexed: TS/JS, Python, Go, Rust, Java, C/C++, Ruby. Dynamic calls are not tracked; grep_search covers the rest.`

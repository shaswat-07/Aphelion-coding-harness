import { toolRetryMiddleware, summarizationMiddleware, modelCallLimitMiddleware, toolCallLimitMiddleware, humanInTheLoopMiddleware, BaseMessage, ToolMessage, ToolCallRequest, AIMessage, HumanMessage } from "langchain";
import { createMiddleware } from "langchain";
import type { AgentContext, ToolCallHooks, ToolContext } from "../agent/types.js";
import { contextSchema } from "../agent/schema.js";
import type { StructuredToolInterface } from "@langchain/core/tools";
import PQueueModule from 'p-queue';
const PQueue = ((PQueueModule as any).default ?? PQueueModule) as typeof import('p-queue').default;
import { ToolCategory, BeforeAgent } from "../agent/types.js";
import { resolveWorkspacePath } from "../tools/fileHelpers.js";
import { createModel } from "../agent/model.js";
import type { ReasoningEffort } from "../agent/model.js";
import { CALL_GRAPH_TOOL_NAMES } from "../indexer/index.js";


export const retryMiddleware= toolRetryMiddleware({
    maxRetries: 3,
    backoffFactor: 2.0,
    initialDelayMs: 1000,
    onFailure: "return_message"
})


export const callLimitMiddleware= modelCallLimitMiddleware({runLimit: 10})

export const toolCallLimit= toolCallLimitMiddleware({runLimit: 15, exitBehavior: 'continue'})


export const summaryMiddleware= summarizationMiddleware({
    model: createModel(),
    trigger:{tokens: 60000}
})

const SENSITIVE_SEGMENTS = new Set(['.env', '.git'])


export const toolCallPaths = (args: Record<string, any> | undefined): string[] => {
    if (!args) return []
    const entries = args.write ?? args.edits
    const paths: unknown[] = Array.isArray(entries) ? entries.map((e: any) => e?.path)
        : Array.isArray(args.paths) ? args.paths : [args.path]
    return paths.filter((p): p is string => typeof p === 'string' && p.length > 0)
}


const needsApproval = (request: ToolCallRequest): boolean => {
    const ctx = request.runtime.context as AgentContext | undefined
    const targetPaths = toolCallPaths(request.toolCall.args)
    if (!ctx || targetPaths.length === 0) return true

    return targetPaths.some((targetPath) => {
        const segments = targetPath.split(/[\\/]/)
        if (segments.some((s) => SENSITIVE_SEGMENTS.has(s))) return true
        try {
            resolveWorkspacePath(targetPath, ctx)
            return false
        } catch {
            return true
        }
    })
}


export const humanInLoop= humanInTheLoopMiddleware({
    interruptMode: 'per_call',
    descriptionPrefix: 'Tool execution needs approval',
    interruptOn: {
        delete_user_file:{
            allowedDecisions: ['approve', 'reject']
        },
        write_user_file:{
            allowedDecisions: ['approve', 'reject'],
            when: needsApproval,
        },
        edit_user_file:{
            allowedDecisions: ['approve', 'reject'],
            when: needsApproval,
        }
    }
})

const buildToolContext = (
    state: { messages: BaseMessage[] },
    tools: StructuredToolInterface[]
): ToolContext => ({
    messages: [...state.messages],

    tools
})


function createToolLock(){
    let shared= 0, exclusive= false
    const waiters: { ex: boolean, go: () => void }[]= []
    const pump= ()=>{
        while(waiters.length){
            const w= waiters[0]!
            if(w.ex){
                if(shared===0 && !exclusive){ waiters.shift(); exclusive= true; w.go() }
                return
            }
            if(exclusive) return
            waiters.shift(); shared++; w.go()
        }
    }
    return async <T>(ex: boolean, fn: () => Promise<T>): Promise<T> => {
        await new Promise<void>((go)=>{ waiters.push({ ex, go }); pump() })
        try { return await fn() }
        finally { if(ex) exclusive= false; else shared--; pump() }
    }
}

export const createBeforeToolCallMiddleware = (
    tools: StructuredToolInterface[],
    hooks: ToolCallHooks
) => {
    const withLock= createToolLock()
    return createMiddleware({
        name: "BeforeToolCallMiddleware",
        wrapToolCall: async (request, handler) => {

            const context = buildToolContext(request.state, tools)
            const toolCall = request.toolCall;
            const registeredTool = request.tool;

            if (!registeredTool) {
                throw new Error(`Unknown tool: ${toolCall.name}`);
            }
            await hooks.beforeToolCall?.({ toolCall, context });
            const toolCategory: ToolCategory | undefined = hooks.toolCategories[registeredTool.name as string];

            if (toolCategory === "write") return withLock(true, async () => handler(request));
            if (toolCategory === 'exec') return withLock(false, async () => handler(request));

            return handler(request);
        }
    });
};


export const createAfterToolCallMiddleware=(
    tools: StructuredToolInterface[],
    hooks: ToolCallHooks
)=>{
    return createMiddleware({
        name: 'AfterToolCallMiddleware',
        contextSchema,
        wrapToolCall: async(request,handler)=>{
            const context = buildToolContext(request.state, tools)

            const toolCall= request.toolCall
            const lastMessage= request.state.messages.at(-1)
            const usage= (lastMessage as any)?.usage_metadata
            const tokensUsed= Number(usage?.total_tokens ?? 0);
            const agentContext = request.runtime.context
            const filePaths= toolCallPaths(toolCall.args)
            const recordToolUsed = (succeeded = true) => {
                if (!agentContext) return
                if (!agentContext.toolsUsed.includes(toolCall.name)) {
                    agentContext.toolsUsed.push(toolCall.name)
                }
                if (succeeded && filePaths.length) {
                    const history = (agentContext.toolHistory[toolCall.name] ??= [])
                    for (const filePath of filePaths) if (!history.includes(filePath)) history.push(filePath)
                }
            }

            let result;
            try{
                result= await handler(request)

            }catch (error) {
                recordToolUsed(false)
                await hooks.afterToolCall?.({
                    toolCall: toolCall,
                    context: context,

                    tokensUsed: tokensUsed,
                    error: error instanceof Error? error : new Error(String(error))
                });

                throw error;
            }
            recordToolUsed(!(ToolMessage.isInstance(result) && result.status === "error"))



            if (ToolMessage.isInstance(result) && result.status === "error") {


                await hooks.afterToolCall?.({
                    toolCall: toolCall,
                    context: context,
                    result: result,
                    tokensUsed:tokensUsed,
                    error: new Error(String(result.content))
                });
                return result;
            }

            await hooks.afterToolCall?.({
                toolCall: toolCall,
                context: context,
                result: result,
                tokensUsed: tokensUsed,
            });

            return result;

        }
    })
}


function forgetCutPartialReads(request: ToolCallRequest, shownText: string): string {
    const ctx = request.runtime.context as { partialReads?: Record<string, string> } & AgentContext | undefined
    const partialReads = ctx?.partialReads
    const files: any[] = Array.isArray(request.toolCall.args?.files) ? request.toolCall.args.files : []
    if (ctx && partialReads) {
        for (const file of files) {
            if (!file?.startLine && !file?.endLine) continue
            const start = Math.max(1, file.startLine ?? 1)
            const end = file.endLine ? Math.max(start, file.endLine) : start + 249
            try {
                const fullPath = resolveWorkspacePath(file.path, ctx)
                const left = (partialReads[fullPath] ?? '').split(',').filter((r) => r && r !== `${start}-${end}`)
                if (left.length) partialReads[fullPath] = left.join(',')
                else delete partialReads[fullPath]
            } catch {                                                      }
        }
    }
    const lastShown = [...shownText.matchAll(/^(\d+) \| /gm)].at(-1)?.[1]
    return `\n[output cut${lastShown ? ` after line ${lastShown}` : ''}: the rest was NOT shown and is not marked as read. ` +
        `Request a smaller range (or use read_symbol for one function) to see it.]`
}


export const createTruncateToolOutputMiddleware = (maxChars: number, exempt: ReadonlySet<string> = new Set()) => {
    const cut = (text: string) =>
        text.length > maxChars ? `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]` : text
    return createMiddleware({
        name: 'TruncateToolOutputMiddleware',
        wrapToolCall: async (request, handler) => {
            const result = await handler(request)
            if (!ToolMessage.isInstance(result) || exempt.has(request.toolCall.name)) return result
            if (typeof result.content === 'string') {
                const original = result.content
                result.content = cut(original)
                if (request.toolCall.name === 'read_user_file' && original.length > maxChars) {
                    result.content += forgetCutPartialReads(request, result.content)
                }
            } else if (Array.isArray(result.content)) {

                const text = result.content
                    .map((block: any) => (typeof block === 'string' ? block : block?.type === 'text' ? block.text : ''))
                    .join('\n')
                result.content = cut(text)
            }
            return result
        }
    })
}


const MAX_REMOTE_FILE_READS = 2
const REMOTE_CODE_TOOLS = new Set(['github_get_file_contents', 'github_search_code'])
export const cloneFirstGuard = () => createMiddleware({
    name: 'CloneFirstGuard',
    wrapToolCall: async (request, handler) => {
        const { name, id } = request.toolCall
        if (!REMOTE_CODE_TOOLS.has(name)) return handler(request)
        const block = (content: string) => new ToolMessage({ tool_call_id: id ?? '', name, status: 'error', content })

        const repoLink = (request.runtime.context as { repoLink?: string } | undefined)?.repoLink
        if (repoLink) {
            return block(`Blocked: ${repoLink} is already cloned locally. Use search_user_file (no fileName lists a folder), grep_search and read_user_file on the clone folder instead of ${name}.`)
        }
        if (name === 'github_get_file_contents') {

            const ids = request.state.messages.flatMap((m: any) => m.tool_calls ?? [])
                .filter((tc: any) => tc.name === name).map((tc: any) => tc.id)
            if (ids.indexOf(id) >= MAX_REMOTE_FILE_READS) {
                return block(`Blocked: ${MAX_REMOTE_FILE_READS} files were already fetched remotely, so this is a BIG task. Call clone_git_repo with https://github.com/owner/repo now, then use search_user_file, grep_search and read_user_file on the folder it returns.`)
            }
        }
        return handler(request)
    },
})

const INVALID_CALL_NOTE = '[harness] Your last tool call was NOT run'
const MAX_INVALID_CALL_RETRIES = 2
export const invalidToolCallGuard = () => createMiddleware({
    name: 'InvalidToolCallGuard',
    afterModel: {
        canJumpTo: ['model'],
        hook: (state) => {
            const last = state.messages.at(-1)
            if (!AIMessage.isInstance(last) || last.tool_calls?.length || !last.invalid_tool_calls?.length) return
            let lastHumanIdx = -1
            state.messages.forEach((m, i) => { if (HumanMessage.isInstance(m) && !m.text.startsWith(INVALID_CALL_NOTE)) lastHumanIdx = i })
            const retries = state.messages.slice(lastHumanIdx + 1)
                .filter((m) => HumanMessage.isInstance(m) && m.text.startsWith(INVALID_CALL_NOTE)).length
            const finish = last.response_metadata?.finish_reason
            const details = last.invalid_tool_calls
                .map((c) => `${c.name ?? '?'} (${c.args?.length ?? 0} chars of args): ${c.error ?? 'arguments are not valid JSON'}`)
                .join('; ')
            console.log(`\n[warn] invalid tool call (finish_reason: ${finish ?? '?'}): ${details}`)
            if (retries >= MAX_INVALID_CALL_RETRIES) return
            return {
                messages: [new HumanMessage(
                    `${INVALID_CALL_NOTE}: its arguments were not valid JSON (${details}). ` +
                    (finish === 'length' ? 'Your reply hit the output token limit. ' : '') +
                    'Resend it now. If it was a big write_user_file, split the files across 2-3 smaller write_user_file calls.'
                )],
                jumpTo: 'model' as const,
            }
        },
    },
})



const EMPTY_RESPONSE_NOTE = '[harness] Your last response was EMPTY'
const MAX_EMPTY_RESPONSE_RETRIES = 2
export const emptyResponseGuard = () => createMiddleware({
    name: 'EmptyResponseGuard',
    afterModel: {
        canJumpTo: ['model'],
        hook: (state) => {
            const last = state.messages.at(-1)
            if (!AIMessage.isInstance(last) || last.tool_calls?.length || last.invalid_tool_calls?.length || last.text?.trim()) return
            let lastHumanIdx = -1
            state.messages.forEach((m, i) => { if (HumanMessage.isInstance(m) && !m.text.startsWith(EMPTY_RESPONSE_NOTE)) lastHumanIdx = i })
            const retries = state.messages.slice(lastHumanIdx + 1)
                .filter((m) => HumanMessage.isInstance(m) && m.text.startsWith(EMPTY_RESPONSE_NOTE)).length
            const finish = last.response_metadata?.finish_reason
            const usage = last.usage_metadata
            console.log(`\n[warn] empty model response (finish_reason: ${finish ?? '?'}, output ${usage?.output_tokens ?? '?'} tokens, ` +
                `reasoning ${usage?.output_token_details?.reasoning ?? '?'}); ${retries < MAX_EMPTY_RESPONSE_RETRIES ? 're-prompting' : 'giving up'}`)
            if (retries >= MAX_EMPTY_RESPONSE_RETRIES) return
            return {
                messages: [new HumanMessage(
                    `${EMPTY_RESPONSE_NOTE}: no text and no tool call (only hidden reasoning), so nothing happened. ` +
                    'Do not plan the whole thing in your head again. Act NOW with a tool call: write the project in steps, ' +
                    'at most 3-4 files (~400 lines) per write_user_file call, then continue with the next files. ' +
                    'If the task is really finished, reply with the final summary as text.'
                )],
                jumpTo: 'model' as const,
            }
        },
    },
})



const guardState: BeforeAgent = {
    failureCount: 0,
    testEditCount: 0,
    appEditCount: 0,
    failuretool: false,
}

const preview = (text: string, max = 80) =>
    text.length > max ? `${text.slice(0, max)}…` : text

function pruneHistoricalPayload(messages: BaseMessage[]): BaseMessage[]{


    let lastHumanIdx= -1
    messages.forEach((m, i)=>{ if(HumanMessage.isInstance(m)) lastHumanIdx= i })

    if (lastHumanIdx <= 0) return messages;

    const markFailure= (idx: number)=>{ if(idx > lastHumanIdx) guardState.failuretool= true }

    return messages.map((msg, idx)=>{
        if(idx>lastHumanIdx) return msg;
        let changed= false
        if(AIMessage.isInstance(msg) && msg.tool_calls?.length){
            const prunedCalls= msg.tool_calls.map(tc=>{

                if(tc.name==='write_user_file' && Array.isArray(tc.args?.write)){
                    let callChanged= false
                    const write= tc.args.write.map((entry: any)=>{
                        const content= entry?.content
                        if(typeof content!=='string' || content.length<=300) return entry
                        callChanged= true
                        return { ...entry, content: `[written to disk: ${content.length} chars — call read_user_file to inspect]` }
                    })
                    if(callChanged){
                        changed= true
                        markFailure(idx)
                        return { ...tc, args:{ ...tc.args, write } }
                    }
                }

                if (tc.name==='edit_user_file' && Array.isArray(tc.args?.edits)){
                    let callChanged= false
                    const edits= tc.args.edits.map((entry: any)=>{
                        const oldString= typeof entry?.old_string==='string' ? entry.old_string : ''
                        const newString= typeof entry?.new_string==='string' ? entry.new_string : ''
                        if(oldString.length + newString.length<=300) return entry
                        callChanged= true
                        return {
                            ...entry,
                            old_string: `[edited on disk: replaced ${oldString.length} chars starting "${preview(oldString)}"]`,
                            new_string: `[with ${newString.length} chars starting "${preview(newString)}" — call read_user_file to inspect]`,
                        }
                    })
                    if(callChanged){
                        changed= true
                        markFailure(idx)
                        return { ...tc, args:{ ...tc.args, edits } }
                    }
                }

                return tc

            })

            if(changed){

                const { tool_calls: _rawToolCalls, ...additional_kwargs }= msg.additional_kwargs ?? {}
                return new AIMessage({
                    content: msg.content,
                    tool_calls: prunedCalls,
                    id: msg.id,
                    name: msg.name,
                    additional_kwargs,
                    response_metadata: msg.response_metadata,
                    usage_metadata: msg.usage_metadata,
                });
            }
        }


        if(ToolMessage.isInstance(msg) && !CALL_GRAPH_TOOL_NAMES.has(msg.name ?? '')){
            const text= msg.text
            if(text.length > 600){
                markFailure(idx)
                return new ToolMessage({
                    id: msg.id,
                    tool_call_id: msg.tool_call_id,
                    name: msg.name,
                    status: msg.status,
                    content: `${text.slice(0, 300)}\n...[truncated ${text.length - 300} chars from earlier turn]`
                })
            }
        }

        return msg;
    })
}

export const pruneContextMiddleware = () =>{
    return createMiddleware({
        name: "PruneContextMiddleware",
        wrapModelCall: async (request, handler) => {
            const prunedMessages = pruneHistoricalPayload(request.messages);

            return handler({
                ...request,
                messages: prunedMessages,
            });
        },
    });
}

const TEST_FILE_PATTERN = /(^|\/)\.?tmp[-_]|\.(test|spec)\./i;
const TEST_INTENT_PATTERN = /\b(test|tests|testing|spec|e2e|unit|integration|jest|vitest|mocha|pytest)\b/i;





const DUPLICATE_EXEMPT = new Set(['read_user_file', 'write_user_file', 'edit_user_file', 'get_file_outline'])
const MAX_EDITS_PER_FILE = 2
const MAX_APP_EDITS_WHEN_FAILING = 2
const MAX_TEST_FILE_WRITES = 2
const MAX_TERMINAL_FAILURES = 2
const MAX_EDIT_FAILURES = 2

export const reductantCallGuard=()=>{
    let userRequestedTests= false
    let hardStopReason: string | null= null

    let terminalStopReason: string | null= null


    let editFailures= 0
    const editsPerFile= new Map<string, number>()
    const commandsRun= new Set<string>()

    const blocked= (id: string | undefined, name: string, content: string)=> new ToolMessage({
        tool_call_id: id ?? '',
        name,
        status: 'error',
        content,
    })

    return createMiddleware({
        name: 'reductantCallGuard',
        contextSchema,
        beforeAgent: (state, runtime) => {
            guardState.appEditCount = 0;
            guardState.testEditCount = 0;
            guardState.failureCount = 0;
            guardState.failuretool = false;
            hardStopReason= null
            terminalStopReason= null
            editFailures= 0
            editsPerFile.clear()
            commandsRun.clear()


            const history= runtime.context?.toolHistory
            if(history) for(const key of Object.keys(history)) delete history[key]

            const lastHuman = [...state.messages]
                .reverse()
                .find((m) => HumanMessage.isInstance(m));
            const promptText = lastHuman?.text ?? "";

            userRequestedTests = TEST_INTENT_PATTERN.test(promptText);
            return undefined
        },
        wrapToolCall: async(request,handler)=>{
            const context= request.runtime.context
            const {name,args,id}= request.toolCall
            const filePaths= toolCallPaths(args)

            if(hardStopReason){
                return blocked(id, name, `Hard stop: ${hardStopReason}. Do not call any more tools; report the situation to the user.`)
            }

            const duplicatePath= DUPLICATE_EXEMPT.has(name)
                ? undefined
                : filePaths.find((p)=> context?.toolHistory?.[name]?.includes(p))
            if (duplicatePath) {
                return blocked(id, name, `Blocked duplicate call: '${name}' already ran on '${duplicatePath}' in this turn. Use the previous result instead.`);
            }

            if(name==='edit_user_file' || name==='write_user_file'){


                const uniquePaths= [...new Set(filePaths)]
                const testPaths= uniquePaths.filter((p)=> TEST_FILE_PATTERN.test(p) && !userRequestedTests)

                const appPaths= name==='edit_user_file' ? uniquePaths.filter((p)=> !testPaths.includes(p)) : []

                if(testPaths.length && guardState.testEditCount>=MAX_TEST_FILE_WRITES){
                    return blocked(id, name, `Blocked: test file '${testPaths[0]}' already got its ${MAX_TEST_FILE_WRITES} writes (1 create + 1 fix) this turn. Stop iterating on tests and report to the user.`);
                }
                const overEdited= appPaths.find((p)=> (editsPerFile.get(p) ?? 0)>=MAX_EDITS_PER_FILE)
                if(overEdited){
                    return blocked(id, name, `Blocked repeated edit: '${overEdited}' was already edited ${MAX_EDITS_PER_FILE} times this turn. Stop and report to the user.`);
                }
                if(appPaths.length && guardState.failuretool && guardState.appEditCount>=MAX_APP_EDITS_WHEN_FAILING){
                    return blocked(id, name, `Blocked: ${MAX_APP_EDITS_WHEN_FAILING} edits already made this turn while the turn is struggling. '${name}' spent its limit, now report to the user.`);
                }


                if(testPaths.length) guardState.testEditCount+=1;
                for(const p of appPaths) editsPerFile.set(p, (editsPerFile.get(p) ?? 0)+1)
                if(appPaths.length) guardState.appEditCount+=1;
            }



            if(name==='run_terminal_command' && terminalStopReason){
                return blocked(id, name, `Blocked: ${terminalStopReason}. The terminal is closed for this turn; other tools still work. Do not retry it, finish with the other tools and report what could not be run.`)
            }

            if(name==='run_terminal_command'){
                const commands: string[]= (Array.isArray(args?.commands) ? args.commands : []).map((c: unknown)=> String(c).trim())
                const repeated= commands.find(c=> commandsRun.has(c))
                if(repeated){
                    hardStopReason= `the command '${repeated}' was already run this turn`
                    return blocked(id, name, `Blocked: '${repeated}' already ran this turn. Hard stop: do not call any more tools; report the result to the user.`);
                }
                for(const c of commands) commandsRun.add(c)
            }

            const response= await handler(request)


            if(name==='edit_user_file' && ToolMessage.isInstance(response) && response.status==='error'){
                editFailures+=1;
                guardState.failuretool= true
                if(editFailures>=MAX_EDIT_FAILURES){
                    hardStopReason= `${editFailures} edit_user_file calls failed this turn`
                    return new ToolMessage({
                        tool_call_id: id ?? '',
                        name,
                        status: 'error',
                        content: `${response.text}\n\n[guard] ${MAX_EDIT_FAILURES} edit_user_file calls have failed this turn. Hard stop: do not call any more tools (do not work around the edit with terminal commands); report the failures to the user.`,
                    });
                }
            }
            if(name==='run_terminal_command' && ToolMessage.isInstance(response)){
                const text = response.text;



                const isFailed = response.status === "error" || !/^Exit code:\s*0\b/m.test(text);
                if(isFailed){
                    guardState.failureCount+=1;
                    guardState.failuretool= true
                }
                if(isFailed && guardState.failureCount>=MAX_TERMINAL_FAILURES){
                    terminalStopReason= `${guardState.failureCount} terminal commands failed this turn`
                    return new ToolMessage({
                        tool_call_id: id ?? '',
                        name,
                        status: 'error',
                        content: `${text}\n\n[guard] ${MAX_TERMINAL_FAILURES} terminal commands have failed this turn, so run_terminal_command is closed for the rest of it. ` +
                            `Other tools (write/edit/read) still work: finish with them, then report what could not be run.`,
                    });
                }
            }
            return response
        }
    })
}


export const createDynamicReasoningMiddleware = () => {
    const models = new Map<ReasoningEffort, ReturnType<typeof createModel>>();
    const modelFor = (effort: ReasoningEffort) => {
        if (!models.has(effort)) models.set(effort, createModel(effort));
        return models.get(effort)!;
    };

    return createMiddleware({
        name: "DynamicReasoningMiddleware",
        contextSchema,
        wrapModelCall: async (request, handler) => {

            const reply = await handler({ ...request, model: modelFor("low") });

            const callsWriteTool =
                AIMessage.isInstance(reply) &&
                reply.tool_calls?.some((call) => call.name === "write_tool_call");
            if (!callsWriteTool) return reply;


            return handler({ ...request, model: modelFor("medium") });
        },
    });
};






import './env.js'
import readline from 'node:readline/promises'
import { stdin, stdout} from 'node:process'
import { createAgent, HumanMessage, SystemMessage, AIMessage } from 'langchain'
import { System_message } from './prompts.js'
import { readFileTool, writeFileTool, editFileTool, deleteFileTool, searchFileTool, terminalTool, grepSearchTool } from '../tools/tools.js'
import { Command, MemorySaver } from '@langchain/langgraph'
import { retryMiddleware, summaryMiddleware, createBeforeToolCallMiddleware, createAfterToolCallMiddleware, humanInLoop, reductantCallGuard, pruneContextMiddleware, toolCallLimit, invalidToolCallGuard, emptyResponseGuard } from '../middleware/middleware.js'
import type { ToolCallHooks, AgentContext, Decision, StreamResult } from './types.js'
import { contextSchema } from './schema.js'
import {uuid7} from 'langsmith'
import { createResearchTools } from '../tools/subagents.js'
import { closeMcp } from '../mcp/client.js'
import { toText, write, trimSentences, trimOutput, printTurnSummary } from './display.js'
import { getToolApprovals, promptUserForDecision } from './helpers.js'
import { tokenTracker, formatUsage } from './tokenTracker.js'
import { createModel } from './model.js'
import { callGraphTools, repoMapMiddleware, symbolBudgetMiddleware } from '../indexer/index.js'


const { githubResearchTool, docsResearchTool } = await createResearchTools()


const tools= [searchFileTool, grepSearchTool, readFileTool, writeFileTool, editFileTool, deleteFileTool, terminalTool, githubResearchTool, docsResearchTool, ...callGraphTools ]


const hooks: ToolCallHooks= {
    executionMode: "safe-parallel",
    toolCategories: {

        read_user_file: "read",
        search_user_file: "search",
        grep_search: "search",
        write_user_file: "write",
        edit_user_file: "write",
        run_terminal_command: "exec",
        delete_user_file: 'write',
        github_research: 'search',
        docs_research: 'search',
        get_file_outline: 'read',
        get_symbol_relation: 'read',
        read_symbol: 'read',
    },
    beforeToolCall: async ({ toolCall, context }) => {
        console.log(`[tool] ${toolCall.name} (history: ${context.messages.length} msgs)`)
    },
    afterToolCall: async ({ toolCall, error }) => {
        if (error) console.log(`[tool] ${toolCall.name} failed: ${error.message}`)
    },
}

const agent= createAgent({
    model: createModel(),
    tools,
    middleware: [

        toolCallLimit,
        humanInLoop,
        reductantCallGuard(),
        repoMapMiddleware(),
        symbolBudgetMiddleware(),
        createBeforeToolCallMiddleware(tools, hooks),
        createAfterToolCallMiddleware(tools, hooks),
        retryMiddleware,
        summaryMiddleware,
        pruneContextMiddleware(),
        invalidToolCallGuard(),
        emptyResponseGuard(),
    ],
    checkpointer: new MemorySaver(),
    contextSchema,
    systemPrompt: System_message
})


const LIMIT_TEXTS= ['Tool call limit exceeded', 'Model call limits exceeded']
const isLimitText= (text: string | undefined)=> !!text && LIMIT_TEXTS.some((t)=> text.trim().startsWith(t))
const finalAnswerModel= createModel()
const FINAL_ANSWER_PROMPT= 'You are out of tool calls for this turn. Write your final answer to the user NOW, without tools: ' +
    'what you built or changed (files), what you verified and how, what failed or could NOT be verified, and the exact next ' +
    'steps or commands to finish. Be concrete and honest; do not claim anything you did not see succeed.'

async function forcedFinalAnswer(finalState: any): Promise<string | undefined>{
    const messages: any[]= finalState?.messages ?? []
    const last= messages.at(-1)
    if(!isLimitText(last?.text)) return undefined

    const history= messages.filter((m)=> !(AIMessage.isInstance(m) && !m.tool_calls?.length && isLimitText(m.text)))
    console.log('\n[limit] tool-call cap reached: asking for a final answer from what was done')
    const final= await finalAnswerModel.invoke(
        [new SystemMessage(System_message), ...history, new HumanMessage(FINAL_ANSWER_PROMPT)],
        { callbacks: [tokenTracker], signal: agentContext.abortController.signal },
    )
    const text= final.text?.trim()
    if(!text) return undefined

    await (agent.graph as any).updateState(threadConfig, { messages: [new AIMessage(text)] })
    return text
}

const threadId= uuid7()

const agentContext: AgentContext={
    rootcwd: process.cwd(),
    toolsUsed: [],
    filesRead: [],
    filesModified: [],
    filesCreated: [],
    filesDeleted: [],
    REASONING_EFFORT: 'low',
    toolHistory:{

    },
    netTokensUsed: 0,
    abortController: new AbortController(),
    callGraphs: {},
    repoMaps: {},
    symbolReadCount: 0,
    readSymbolIds: new Set(),
}

const threadConfig={
    configurable:{thread_id: threadId},
    context: agentContext
}


let turnRunning= false

async function runAndRender(input: { messages: HumanMessage[] } | Command): Promise<StreamResult>{

    const stream= await agent.streamEvents(
        input,
        {...threadConfig, callbacks: [tokenTracker], signal: agentContext.abortController.signal, version: "v3", recursionLimit: 200 }
    )

    let answer= ''
    const messagesDone= (async()=>{
        for await (const message of stream.messages){
            let reasoning= ''
            let reasoningShown= false
            answer= ''
            const flushReasoning= ()=>{
                if(reasoningShown || !reasoning.trim()) return
                reasoningShown= true
                write(`\n[thinking] ${trimSentences(reasoning)}\n`)
            }
            for await (const event of message){
                if(event.event!=='content-block-delta') continue
                if(event.delta.type==='reasoning-delta'){
                    reasoning+= event.delta.reasoning
                }else if(event.delta.type==='text-delta'){
                    flushReasoning()
                    answer+= event.delta.text
                    write(event.delta.text)
                }
            }
            flushReasoning()
        }
    })()

    const toolsDone= (async()=>{
        for await (const toolCall of stream.toolCalls){
            const status= await toolCall.status
            if(status==='error'){
                write(`\n[${toolCall.name}] error: ${trimOutput(toText(await toolCall.error))}\n`)
                continue
            }
            const output= await toolCall.output
            if(output===undefined){
                write(`\n[${toolCall.name}] paused: waiting for your approval\n`)
                continue
            }
            write(`\n[${toolCall.name}] ${trimOutput(toText(output))}\n`)
        }
    })()

    await Promise.all([messagesDone, toolsDone])

    const finalState: any= await stream.output

    const approvals= getToolApprovals(stream.interrupts, finalState)

    return { answer, approvals, finalState }
}


async function AgentLoop(rl: readline.Interface){
    while(true){
        agentContext.filesModified=[];
        agentContext.filesCreated=[];
        agentContext.filesDeleted=[];
        agentContext.filesRead=[]
        tokenTracker.resetTurn()
        const input= await rl.question('You: ')
        if(input.toLocaleLowerCase()==='exit') break
        if(!input.trim()) continue

        agentContext.symbolReadCount= 0
        agentContext.readSymbolIds?.clear()
        agentContext.userPrompt= input


        agentContext.abortController = new AbortController();
        turnRunning= true

        try{
            process.stdout.write('AI: ')
            let result= await runAndRender({messages: [new HumanMessage(input)]})


            while(result.approvals.length > 0){
                const decisions: Record<string, Decision>= {}
                for(const [i, approval] of result.approvals.entries()){
                    if(!approval.id) continue
                    decisions[approval.id]= await promptUserForDecision(rl, approval.value, agentContext.abortController.signal)
                }
                process.stdout.write('AI: ')
                result= await runAndRender(new Command({ resume: decisions }))
            }

            const lastMessage= result.finalState?.messages?.at(-1)
            const forced= await forcedFinalAnswer(result.finalState)
            if(forced) write(`\n${forced}`)
            else if(!result.answer.trim() && lastMessage) write(toText(lastMessage.text))
            write('\n')
        }catch(err: any){
            if(err?.name==='AbortError' || agentContext.abortController.signal.aborted){
                console.log('\n[Turn aborted by user]')
            } else {
                console.error('\n[agent error]', err instanceof Error ? err.message : err)
            }
        }finally{
            turnRunning= false

            agentContext.netTokensUsed= tokenTracker.session.total
            printTurnSummary(agentContext)
            console.log(`Tokens this turn: ${formatUsage(tokenTracker.turn)}`)
            console.log(`Tokens this session: ${formatUsage(tokenTracker.session)}`)
            if(tokenTracker.missingUsage) console.log(`[warn] ${tokenTracker.missingUsage} LLM call(s) returned no usage data, so the totals above are an undercount`)
        }
    }
    rl.close()
}



export async function startAgent(){
    const rl= readline.createInterface({
        input: stdin,
        output: stdout
    })

    rl.on('SIGINT',()=>{
        if(turnRunning && !agentContext.abortController.signal.aborted){
            console.log('\n[Cancelling current run...]')
            agentContext.abortController.abort()
        }else{
            rl.close()
            closeMcp().finally(()=> process.exit(0))
        }
    })

    try{
        await AgentLoop(rl)
    }finally{
        await closeMcp()
    }
}

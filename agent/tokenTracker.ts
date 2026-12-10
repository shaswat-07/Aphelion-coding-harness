

import { BaseCallbackHandler } from '@langchain/core/callbacks/base'
import type { LLMResult } from '@langchain/core/outputs'

export interface TokenUsage {
    calls: number
    input: number
    output: number
    reasoning: number
    cached: number
    total: number
}

const empty= (): TokenUsage => ({ calls: 0, input: 0, output: 0, reasoning: 0, cached: 0, total: 0 })

function usageFromResult(output: LLMResult){

    for(const gens of output.generations){
        for(const gen of gens as any[]){
            const u= gen?.message?.usage_metadata
            if(u) return {
                input: u.input_tokens ?? 0,
                output: u.output_tokens ?? 0,
                reasoning: u.output_token_details?.reasoning ?? 0,
                cached: u.input_token_details?.cache_read ?? 0,
                total: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
            }
        }
    }
    const t= (output.llmOutput as any)?.tokenUsage ?? (output.llmOutput as any)?.usage
    if(t){
        const input= t.promptTokens ?? t.prompt_tokens ?? 0
        const out= t.completionTokens ?? t.completion_tokens ?? 0
        return { input, output: out, reasoning: 0, cached: 0, total: t.totalTokens ?? t.total_tokens ?? input + out }
    }
    return undefined
}

export class TokenTracker extends BaseCallbackHandler {
    name= 'token_tracker'

    awaitHandlers= true
    turn: TokenUsage= empty()
    session: TokenUsage= empty()
    missingUsage= 0
    private counted= new Set<string>()


    private agentOf= new Map<string, string>()

    override async handleChatModelStart(_llm: unknown, _messages: unknown, runId: string, _parentRunId?: string, _extra?: unknown, _tags?: string[], metadata?: Record<string, unknown>){
        if(!process.env.TOKEN_DEBUG) return
        const ns= String(metadata?.langgraph_checkpoint_ns ?? '')
        this.agentOf.set(runId, ns.includes('tools:') ? 'subagent' : ns ? 'main' : 'other')
    }

    resetTurn(){
        this.turn= empty()
        this.missingUsage= 0
        this.counted.clear()
    }

    override async handleLLMEnd(output: LLMResult, runId: string){
        if(this.counted.has(runId)) return
        this.counted.add(runId)
        const u= usageFromResult(output)
        if(!u){ this.missingUsage++; return }


        if(process.env.TOKEN_DEBUG){
            const calls= (output.generations.flat() as any[]).flatMap((g)=> g?.message?.tool_calls ?? [])
                .map((tc: any)=> `${tc.name}(${JSON.stringify(tc.args).slice(0, 120)})`)
            console.log(`\n[tokens] call ${this.turn.calls + 1} [${this.agentOf.get(runId) ?? '?'}]: input ${u.input} (cached ${u.cached}), output ${u.output} (reasoning ${u.reasoning})${calls.length ? ` -> ${calls.join(' | ')}` : ' -> (text answer)'}`)
        }
        for(const bucket of [this.turn, this.session]){
            bucket.calls++
            bucket.input+= u.input
            bucket.output+= u.output
            bucket.reasoning+= u.reasoning
            bucket.cached+= u.cached
            bucket.total+= u.total
        }
    }
}

export function formatUsage(u: TokenUsage){
    const extra= [
        u.reasoning ? `reasoning ${u.reasoning}` : '',
        u.cached ? `cached ${u.cached}` : '',
    ].filter(Boolean).join(', ')
    return `${u.total} (input ${u.input}, output ${u.output}${extra ? `, ${extra}` : ''}) across ${u.calls} LLM call${u.calls===1 ? '' : 's'}`
}


export const tokenTracker= new TokenTracker()

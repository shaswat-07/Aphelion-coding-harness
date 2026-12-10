
import type { Interface as ReadlineInterface } from 'node:readline/promises'
import { isToolApprovalInterrupt } from 'langchain'
import type { Interrupt, ToolApprovalRequest } from 'langchain'
import type { Decision, ToolApproval } from './types.js'
import { write } from './display.js'

export function getToolApprovals(
    streamInterrupts: readonly { interruptId: string, payload: unknown }[] | undefined,
    finalState: any
): ToolApproval[]{
    const fromStream: Interrupt[]= (streamInterrupts ?? []).map((i)=> ({ id: i.interruptId, value: i.payload }))
    const pending: Interrupt[]= fromStream.length > 0 ? fromStream : (finalState?.__interrupt__ ?? [])
    return pending.filter(isToolApprovalInterrupt)
}


export async function promptUserForDecision(
    rl: ReadlineInterface,
    request: ToolApprovalRequest,
    signal: AbortSignal
): Promise<Decision>{
    while(true){
        const answer= (await rl.question('  Approve? (y/n): ', { signal })).trim().toLowerCase()
        if(answer==='y' || answer==='yes'){
            write(`[approval] ${request.name} approved\n`)
            return { type: 'approve' }
        }
        if(answer==='n' || answer==='no'){
            const reason= (await rl.question('  Rejection reason (optional): ', { signal })).trim()
            write(`[approval] ${request.name} rejected\n`)

            return {
                type: 'reject',
                message: reason
                    ? `User rejected this ${request.name} call: ${reason}`
                    : `User rejected this ${request.name} call (writing outside the workspace or touching protected files is not allowed).`,
            }
        }
        write('  Please answer y or n.\n')
    }
}

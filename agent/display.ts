

import type { AgentContext } from "./types.js"


export function toText(value: unknown): string {
    if(value==null) return ''
    if(typeof value==='string') return value
    if(typeof value==='object' && 'content' in value){
        return toText((value as {content: unknown}).content)
    }
    try{
        return JSON.stringify(value)
    }catch{
        return String(value)
    }
}

export function write(value: unknown){
    try{
        process.stdout.write(toText(value))
    }catch(err){
        console.error('[write error]', err)
    }
}



export function trimSentences(text: string, maxSentences= 2, maxChars= 200): string {
    const flat= text.replace(/\s+/g, ' ').trim()
    const sentences= flat.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [flat]
    let out= sentences.slice(0, maxSentences).join('').trim()
    if(out.length > maxChars) out= out.slice(0, maxChars).trimEnd()
    return out.length < flat.length ? `${out}…` : out
}



export function trimOutput(text: string, maxLines= 3, maxChars= 300): string {
    const lines= text.trim().split('\n')
    let out= lines.slice(0, maxLines).join('\n')
    if(out.length > maxChars) out= out.slice(0, maxChars).trimEnd()
    const hidden= text.trim().length - out.length
    return hidden > 0 ? `${out}… (+${hidden} chars)` : out
}




export function printTurnSummary(ctx: AgentContext){
    if(ctx.filesRead.length>0){
        console.log('Files Read: ',[...ctx.filesRead])
    }
    if(ctx.filesModified.length>0 ){
        console.log('Files Modified: ',[...ctx.filesModified])
    }
    if(ctx.filesCreated.length>0 ){
        console.log('Files Created: ',[...ctx.filesCreated])
    }
    if(ctx.filesDeleted.length>0 ){
        console.log('Files Deleted: ',[...ctx.filesDeleted])
    }
}

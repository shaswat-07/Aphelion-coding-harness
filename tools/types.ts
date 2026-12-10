import type { ToolRuntime, AnyAgentMiddleware } from 'langchain'
import type { StructuredToolInterface } from '@langchain/core/tools'
import type { AgentContext,ToolContext } from '../agent/types.ts'


export type GithubResearchContext = AgentContext & {
    filesRead: string[]
    repoLink: string
    repoPath: string
    partialReads: Record<string, string>
    researchQuery?: string
}


export type Runtime = ToolRuntime<unknown, AgentContext | GithubResearchContext>


export interface SubagentSpec {
    name: string
    description: string
    systemPrompt: string
    tools: StructuredToolInterface[]
    middleware?: AnyAgentMiddleware[]
}

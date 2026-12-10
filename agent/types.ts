import { BaseMessage } from "langchain";
import type { ToolCall } from "@langchain/core/messages";
import { StructuredToolInterface } from "@langchain/core/tools";
import type * as z from "zod"
import type { contextSchema } from "./schema.js"
import type { Interrupt, ToolApprovalRequest } from "langchain";


export type ModelType =
    | "deepseek/deepseek-v4.1-flash-1017"
    | "deepseek-flash"
    | "deepseek-v4-pro"
    | "gpt-4.1-mini"
    | "openai/gpt-oss-120b"
    | "anthropic/claude-sonnet-4.6"
    | "google/gemini-4-neon"
    | "mistralai/mistral-large-4-0"
    | "meta-llama/llama-4-maverick"
    | "cohere/command-a-plus"
    | "x-ai/grok-4.7"
    | "qwen/qwen4-35b-a3b"
    | "moonshotai/kimi-k3.1-pro"
    | "z-ai/glm-5.4"
    | "amazon/nova-2-lite-v1"
    | "gpt-oss-120b";


export type ProviderType =
    | "openrouter"
    | "openai"
    | "deepseek"
    | "groq"
    | "anthropic"
    | "google"
    | "mistral"
    | "meta"
    | "cohere"
    | "xai"
    | "cerebras"
    | "qwen"
    | "moonshot"
    | "zhipu"
    | "amazon";

export interface ModelSelection {
    provider: ProviderType;
    model: ModelType;
}

export type ToolExecutionMode = "parallel" | "sequential" | "safe-parallel";

export type ToolCategory = "read" | "write" | "exec" | "search";

export type ToolCategoryMap = Record<string, ToolCategory>;


export interface ToolContext{
    messages: BaseMessage[],
    tools?: StructuredToolInterface[]
}


export type AgentContext= z.infer<typeof contextSchema>


export interface BeforeAgent{
    failureCount: number,
    testEditCount: number,
    appEditCount: number,
    failuretool: boolean
}


export interface BeforeToolCallParams{
    toolCall: ToolCall,
    context: ToolContext
}


export interface AfterToolCallParams{
    toolCall: ToolCall,
    context: ToolContext,
    tokensUsed: number,
    result? : unknown,
    error?: Error
}


export type BeforeToolCall=(
    params: BeforeToolCallParams,
)=>Promise<void>


export type AfterToolCall=(
    params: AfterToolCallParams
)=> Promise<void>



export interface ToolCallHooks {
    executionMode: ToolExecutionMode;
    toolCategories: ToolCategoryMap;
    beforeToolCall?: BeforeToolCall;
    afterToolCall?: AfterToolCall;
}


export type ToolApproval= Interrupt<ToolApprovalRequest>


export type Decision= { type: "approve" } | { type: "reject"; message: string }


export interface StreamResult{
    answer: string,
    approvals: ToolApproval[],
    finalState: any
}

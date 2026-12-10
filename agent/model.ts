

import { ChatOpenRouter } from '@langchain/openrouter'
import { tokenTracker } from './tokenTracker.js'
import type { ModelSelection, ModelType, ProviderType } from './types.js'

export const REASONING_EFFORT = 'medium'
export type ReasoningEffort = 'low' | 'medium' | 'high'

interface ProviderConfig {
    model: ModelType
    baseURL: string
    apiKeyEnv: string
    maxTokens: number
}

const PROVIDERS: Record<ProviderType, ProviderConfig> = {
    openrouter: {
        model: 'deepseek/deepseek-v4.1-flash-1017',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 75000,
    },
    openai: {
        model: 'gpt-4.1-mini',
        baseURL: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        maxTokens: 32000,
    },
    deepseek: {
        model: 'deepseek-flash',
        baseURL: 'https://api.deepseek.com',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        maxTokens: 75000,
    },
    groq: {
        model: 'openai/gpt-oss-120b',
        baseURL: 'https://api.groq.com/openai/v1',
        apiKeyEnv: 'GROQ_API_KEY',
        maxTokens: 60000,
    },


    anthropic: {
        model: 'anthropic/claude-sonnet-4.6',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 64000,
    },
    google: {
        model: 'google/gemini-4-neon',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 64000,
    },
    mistral: {
        model: 'mistralai/mistral-large-4-0',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    meta: {
        model: 'meta-llama/llama-4-maverick',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 24000,
    },
    cohere: {
        model: 'cohere/command-a-plus',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    xai: {
        model: 'x-ai/grok-4.7',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    qwen: {
        model: 'qwen/qwen4-35b-a3b',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    moonshot: {
        model: 'moonshotai/kimi-k3.1-pro',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 64000,
    },
    zhipu: {
        model: 'z-ai/glm-5.4',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    amazon: {
        model: 'amazon/nova-2-lite-v1',
        baseURL: 'https://openrouter.ai/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        maxTokens: 32000,
    },
    cerebras: {
        model: 'gpt-oss-120b',
        baseURL: 'https://api.cerebras.ai/v1',
        apiKeyEnv: 'CEREBRAS_API_KEY',
        maxTokens: 32000,
    },
}

const MODEL_TYPES = new Set<ModelType>([
    'deepseek/deepseek-v4.1-flash-1017',
    'deepseek-flash',
    'deepseek-v4-pro',
    'gpt-4.1-mini',
    'openai/gpt-oss-120b',
    'anthropic/claude-sonnet-4.6',
    'google/gemini-4-neon',
    'mistralai/mistral-large-4-0',
    'meta-llama/llama-4-maverick',
    'cohere/command-a-plus',
    'x-ai/grok-4.7',
    'qwen/qwen4-35b-a3b',
    'moonshotai/kimi-k3.1-pro',
    'z-ai/glm-5.4',
    'amazon/nova-2-lite-v1',
    'gpt-oss-120b',
])

const PROVIDER_MODELS: Record<ProviderType, ReadonlySet<ModelType>> = {
    openrouter: MODEL_TYPES,
    openai: new Set(['gpt-4.1-mini']),
    deepseek: new Set(['deepseek-flash', 'deepseek-v4-pro']),
    groq: new Set(['openai/gpt-oss-120b']),
    anthropic: new Set(['anthropic/claude-sonnet-4.6']),
    google: new Set(['google/gemini-4-neon']),
    mistral: new Set(['mistralai/mistral-large-4-0']),
    meta: new Set(['meta-llama/llama-4-maverick']),
    cohere: new Set(['cohere/command-a-plus']),
    xai: new Set(['x-ai/grok-4.7']),
    qwen: new Set(['qwen/qwen4-35b-a3b']),
    moonshot: new Set(['moonshotai/kimi-k3.1-pro']),
    zhipu: new Set(['z-ai/glm-5.4']),
    amazon: new Set(['amazon/nova-2-lite-v1']),
    cerebras: new Set(['gpt-oss-120b']),
}

function getProvider(value: string | undefined): ProviderType {
    const provider = value || 'openrouter'
    if (!Object.hasOwn(PROVIDERS, provider)) {
        throw new Error(`Unsupported MODEL_PROVIDER "${provider}". Choose one of: ${Object.keys(PROVIDERS).join(', ')}`)
    }
    return provider as ProviderType
}

function getModelName(value: string | undefined, provider: ProviderType): ModelType {
    const model = value || PROVIDERS[provider].model
    if (!MODEL_TYPES.has(model as ModelType)) {
        throw new Error(`Unsupported MODEL_NAME "${model}". Add it to ModelType in agent/types.ts before using it.`)
    }
    if (!PROVIDER_MODELS[provider].has(model as ModelType)) {
        throw new Error(`MODEL_NAME "${model}" is not configured for provider "${provider}"`)
    }
    return model as ModelType
}

export const MODEL_PROVIDER: ProviderType = getProvider(process.env.MODEL_PROVIDER)
export const MODEL_NAME: ModelType = getModelName(process.env.MODEL_NAME ?? process.env.MODEL_ID, MODEL_PROVIDER)
export const MODEL_SELECTION: ModelSelection = { provider: MODEL_PROVIDER, model: MODEL_NAME }

function reasoningParams(provider: ProviderType, effort: ReasoningEffort): Record<string, unknown> | undefined {
    if (provider === 'openrouter') return { reasoning: { effort } }
    if (provider === 'deepseek') {

        return { reasoning_effort: effort === 'low' ? 'low' : effort === 'medium' ? 'high' : 'max' }
    }
    return undefined
}


export function createModel(effort: ReasoningEffort = REASONING_EFFORT) {
    const config = PROVIDERS[MODEL_PROVIDER]
    const apiKey = process.env[config.apiKeyEnv] ?? process.env.MODEL_API_KEY
    if (!apiKey) throw new Error(`${config.apiKeyEnv} (or MODEL_API_KEY) is required for provider "${MODEL_PROVIDER}"`)

    return new ChatOpenRouter({
        model: MODEL_NAME,
        apiKey,
        baseURL: process.env.MODEL_BASE_URL || config.baseURL,
        maxTokens: config.maxTokens,
        modelKwargs: reasoningParams(MODEL_PROVIDER, effort),
        callbacks: [tokenTracker],
    })
}

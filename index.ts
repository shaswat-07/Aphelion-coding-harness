

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import './agent/env.js'
import { MODEL_NAME, MODEL_PROVIDER } from './agent/model.js'


export { createModel, MODEL_NAME, MODEL_PROVIDER, MODEL_SELECTION } from './agent/model.js'
export type { ModelSelection, ModelType, ProviderType } from './agent/types.js'

export async function startAgent(): Promise<void> {
    const { startAgent: run } = await import('./agent/agent.js')
    await run()
}

export async function main(): Promise<void> {
    console.log(`[assistant] starting ${MODEL_PROVIDER}/${MODEL_NAME}; terminal commands use Docker sandboxing`)
    await startAgent()
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    void main().catch((error: unknown) => {
        console.error('[assistant] failed to start:', error instanceof Error ? error.message : String(error))
        process.exitCode = 1
    })
}

import { MCPAdapter } from '@langchain/mcp-adapters'
import path from 'node:path'
import { fileURLToPath } from 'node:url'


const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const githubServerCommand = process.env.GITHUB_MCP_SERVER_PATH || path.join(projectRoot, '.bin', 'github-mcp-server')


export const mcpAdapter = new MCPAdapter({
    servers: {
        github: {
            command: githubServerCommand,
            outputHandling: 'content',
            args: [
            'stdio',
            '--read-only',
            '--tools=search_repositories,search_code,get_file_contents,issue_read'
            ],
            env: {
                GITHUB_PERSONAL_ACCESS_TOKEN: process.env.GITHUB_PERSONAL_ACCESS_TOKEN!,
            },
        },
        
        docs: {
            transport: 'http',
            url: 'https://mcp.context7.com/mcp',
            ...(process.env.CONTEXT7_API_KEY
                ? { headers: { CONTEXT7_API_KEY: process.env.CONTEXT7_API_KEY } }
                : {}),
        },
    },
})

export const closeMcp = () => mcpAdapter.close()

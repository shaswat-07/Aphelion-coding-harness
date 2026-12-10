# Aphelion Coding Harness

**A TypeScript coding agent with a Docker-isolated terminal and focused GitHub repository research.**

Aphelion combines LangChain agents and MCP tools with a source index that maps imports and calls, ranks important symbols, and helps the research subagent inspect large repositories without loading every file into the prompt.

## Features

- **Docker-backed terminal:** model-provided shell commands run in a container with a read-only root filesystem, dropped Linux capabilities, resource limits, and networking disabled by default.
- **Repository research:** a read-only GitHub MCP connection supports repository and code search, file reads, and issue reads.
- **Call graph and repo map:** Tree-sitter indexes supported source files; PageRank prioritizes relevant files and symbols for targeted follow-up.
- **Tool and context guardrails:** workspace path checks, approval prompts for sensitive writes, tool-call limits, and output pruning help keep runs focused.
- **Multiple model options:** select from 15 configured providers, using direct APIs where configured or OpenRouter's catalog for supported vendor models.
- **CLI and library entry points:** run the interactive agent or import `main`, `startAgent`, and `createModel` from `index.ts`.

## How it fits together

```mermaid
flowchart TD
    User[Task] --> Agent[Main coding agent]
    Agent --> Files[Workspace file tools]
    Agent --> Sandbox[Docker terminal sandbox]
    Agent --> Research[GitHub research subagent]
    Research --> MCP[Read-only GitHub MCP]
    Research --> Clone[Temporary local clone]
    Clone --> Index[Call graph and ranked repo map]
    Index --> Research
    Research --> Agent
```

## Quick start

### Prerequisites

- Node.js 20 or later and npm
- Python 3 and `venv`
- Docker Engine or Docker Desktop running, with permission to use Docker
- Git
- The official [GitHub MCP Server](https://github.com/github/github-mcp-server) executable for GitHub research
- API credentials for the model provider you select

### Install

```bash
git clone https://github.com/shaswat-07/Aphelion-coding-harness.git
cd Aphelion-coding-harness


npm ci
python3 -m venv indexer/.venv
indexer/.venv/bin/pip install -r indexer/requirements.txt
cp .env.example .env



Edit `.env` and add your model key and a read-only-capable GitHub token. Put the official `github-mcp-server` executable at `.bin/github-mcp-server`, or set `GITHUB_MCP_SERVER_PATH` to its location. The `.bin/` directory and `.env` are ignored by Git.

On Linux or macOS, make the downloaded executable runnable with `chmod +x .bin/github-mcp-server`.

### Run

```bash
npm start
```

The terminal sandbox uses Docker. It disables network access by default; for a task that needs downloads, set `ASSISTANT_DOCKER_NETWORK=bridge` in `.env` and restart the assistant.

## Configuration

The agent loads `.env` relative to this project, regardless of the directory it is launched from. Values already supplied by the process environment take precedence over `.env` values.

### Model providers

Set `MODEL_PROVIDER` and its API key. `MODEL_NAME` (or `MODEL_ID`) selects a configured model, and `MODEL_BASE_URL` can override the endpoint.

| Provider | Default model | API key |
| --- | --- | --- |
| `openrouter` | `deepseek/deepseek-v4.1-flash-1017` | `OPENROUTER_API_KEY` |
| `openai` | `gpt-4.1-mini` | `OPENAI_API_KEY` |
| `deepseek` | `deepseek-flash` | `DEEPSEEK_API_KEY` |
| `groq` | `openai/gpt-oss-120b` | `GROQ_API_KEY` |
| `anthropic` | `anthropic/claude-sonnet-4.6` | `OPENROUTER_API_KEY` |
| `google` | `google/gemini-4-neon` | `OPENROUTER_API_KEY` |
| `mistral` | `mistralai/mistral-large-4-0` | `OPENROUTER_API_KEY` |
| `meta` | `meta-llama/llama-4-maverick` | `OPENROUTER_API_KEY` |
| `cohere` | `cohere/command-a-plus` | `OPENROUTER_API_KEY` |
| `xai` | `x-ai/grok-4.7` | `OPENROUTER_API_KEY` |
| `qwen` | `qwen/qwen4-35b-a3b` | `OPENROUTER_API_KEY` |
| `moonshot` | `moonshotai/kimi-k3.1-pro` | `OPENROUTER_API_KEY` |
| `zhipu` | `z-ai/glm-5.4` | `OPENROUTER_API_KEY` |
| `amazon` | `amazon/nova-2-lite-v1` | `OPENROUTER_API_KEY` |
| `cerebras` | `gpt-oss-120b` | `CEREBRAS_API_KEY` |

OpenAI, DeepSeek, Groq, and Cerebras use their direct APIs. Anthropic, Google, Mistral, Meta, Cohere, xAI, Qwen, Moonshot, Zhipu, and Amazon are routed through OpenRouter and use an OpenRouter key.

Example `.env` settings:

```dotenv
MODEL_PROVIDER=openrouter
MODEL_NAME=deepseek/deepseek-v4.1-flash-1017
OPENROUTER_API_KEY=your-key-here
GITHUB_PERSONAL_ACCESS_TOKEN=your-read-only-token-here
```

### GitHub MCP

The GitHub server starts in stdio mode with read-only mode and a limited tool list. Install a release binary from the [official releases page](https://github.com/github/github-mcp-server/releases), then place it at `.bin/github-mcp-server` or set `GITHUB_MCP_SERVER_PATH`. Set `GITHUB_PERSONAL_ACCESS_TOKEN` in `.env`; use a token with only the access needed for the repositories you research.

### Docker sandbox

| Variable | Default | Purpose |
| --- | --- | --- |
| `ASSISTANT_DOCKER_IMAGE` | `node:22-bookworm-slim` | Container image used for terminal commands |
| `ASSISTANT_DOCKER_NETWORK` | `none` | Set to `bridge` for commands that need network access |

The sandbox mounts the active workspace read/write, keeps the container root filesystem read-only, drops capabilities, and applies process, memory, CPU, and timeout limits. Docker must be running and accessible to the account that starts the agent.

## Repository research tools

For larger GitHub research tasks, the subagent clones a repository into a unique temporary workspace folder. The clone tool returns its actual path; the subagent uses that returned path for read and code-index tools rather than reconstructing a path from the repository name.

The indexer builds a call graph and ranked repo map. Its tools support:

- `get_file_outline` to inspect file structure
- `get_symbol_relation` to trace callers and callees
- `read_symbol` to read selected definitions
- `grep_search` and `read_user_file` for details outside the index

## Development checks

```bash
npm run typecheck
npm run test:calculator
```


## Programmatic use

```ts
import { createModel, startAgent } from './index.js'

const model = createModel()
await startAgent()
```

Importing `index.ts` does not start the CLI automatically.

## Publish to GitHub

This folder is initialized as a Git repository on the `main` branch. Create an empty repository on GitHub, then connect and push it:

```bash
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPOSITORY.git
git push -u origin main
```

The ignore rules exclude `.env`, the downloaded GitHub MCP binary, dependencies, the Python virtual environment, and temporary clones. `.env.example` is included as the safe configuration template.


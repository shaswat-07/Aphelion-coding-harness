import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

const execFileAsync = promisify(execFile)

export interface DockerCommandOptions {
    command: string
    workspaceRoot: string
    cwd: string
    signal?: AbortSignal
    timeoutMs: number
}


export async function runDockerCommand({ command, workspaceRoot, cwd, signal, timeoutMs }: DockerCommandOptions) {
    const root = path.resolve(workspaceRoot)
    const workingDirectory = path.resolve(cwd)
    const relativeCwd = path.relative(root, workingDirectory)
    if (relativeCwd === '..' || relativeCwd.startsWith(`..${path.sep}`) || path.isAbsolute(relativeCwd)) {
        throw new Error(`Command working directory is outside the workspace (${root})`)
    }

    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000
    const image = process.env.ASSISTANT_DOCKER_IMAGE || 'node:22-bookworm-slim'
    const network = process.env.ASSISTANT_DOCKER_NETWORK || 'none'
    if (network !== 'none' && network !== 'bridge') {
        throw new Error('ASSISTANT_DOCKER_NETWORK must be "none" or "bridge"')
    }
    const containerCwd = relativeCwd ? path.posix.join('/workspace', ...relativeCwd.split(path.sep)) : '/workspace'
    const args = [
        'run', '--rm', '--init',
        '--network', network,
        '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '256', '--memory', '1g', '--cpus', '2',
        '--user', `${uid}:${gid}`,
        '--volume', `${root}:/workspace:rw`, '--workdir', containerCwd,
        '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m',
        '--env', 'HOME=/tmp', '--env', 'CI=1', '--env', 'FORCE_COLOR=0', '--env', 'NO_COLOR=1',
        image, '/bin/bash', '-lc', command,
    ]

    try {
        const result = await execFileAsync('docker', args, {
            cwd: root,
            signal,
            timeout: timeoutMs,
            maxBuffer: 10 * 1024 * 1024,
            encoding: 'utf8',
        })
        return { stdout: String(result.stdout), stderr: String(result.stderr) }
    } catch (error) {
        const e = error as NodeJS.ErrnoException & { stderr?: string }
        if (e.code === 'ENOENT') throw new Error('Docker CLI is not installed or not available on PATH')
        if (/docker\.sock.*permission denied|permission denied.*docker\.sock/i.test(e.stderr ?? e.message ?? '')) {
            throw new Error('Cannot access Docker. Start the Docker service and add this account to the docker group, then sign out and back in.')
        }
        throw error
    }
}

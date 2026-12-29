import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MCP_SERVER_NAME } from './config';

export interface ServerEndpoint {
    url: string;
    token?: string;
}

/** Arguments for `claude mcp add` (local scope = only for the project directory it runs in). */
export function buildClaudeAddArgs(endpoint: ServerEndpoint): string[] {
    const args = ['mcp', 'add', '--scope', 'local', '--transport', 'http', MCP_SERVER_NAME, endpoint.url];
    if (endpoint.token) {
        args.push('--header', `Authorization: Bearer ${endpoint.token}`);
    }
    return args;
}

/** The same command as a copy-pasteable shell line. */
export function buildClaudeAddCommand(endpoint: ServerEndpoint): string {
    return ['claude', ...buildClaudeAddArgs(endpoint)].map(a => (/^[\w./:@=-]+$/.test(a) ? a : `"${a}"`)).join(' ');
}

const WINDOWS = process.platform === 'win32';

async function isExecutable(file: string): Promise<boolean> {
    try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) {
            return false;
        }
        if (!WINDOWS) {
            await fs.access(file, fs.constants.X_OK);
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Locates the Claude Code CLI. VS Code started from a desktop launcher often has a
 * reduced PATH, so the usual install locations are checked as well.
 */
export async function findClaude(configuredPath?: string): Promise<string | undefined> {
    if (configuredPath) {
        return (await isExecutable(configuredPath)) ? configuredPath : undefined;
    }
    const home = os.homedir();
    const dirs = [
        ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
        path.join(home, '.claude', 'local'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
        ...(WINDOWS && process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
    ];
    const names = WINDOWS ? ['claude.exe', 'claude.cmd'] : ['claude'];
    for (const dir of dirs) {
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (await isExecutable(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}

interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

function run(file: string, args: string[], cwd: string): Promise<ExecResult> {
    return new Promise(resolve => {
        execFile(
            file,
            args,
            // .cmd shims can only be started through a shell
            { cwd, timeout: 60_000, windowsHide: true, shell: WINDOWS && file.toLowerCase().endsWith('.cmd') },
            (err, stdout, stderr) => {
                const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
                resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) });
            },
        );
    });
}

/**
 * Registers the server with Claude Code for the project directory `cwd`
 * (`claude mcp remove` + `claude mcp add`, local scope), replacing an older registration.
 */
export async function registerWithClaude(claude: string, cwd: string, endpoint: ServerEndpoint): Promise<void> {
    // Fails harmlessly when nothing is registered yet.
    await run(claude, ['mcp', 'remove', '--scope', 'local', MCP_SERVER_NAME], cwd);
    const result = await run(claude, buildClaudeAddArgs(endpoint), cwd);
    if (result.code !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        throw new Error(`'claude mcp add' failed (exit ${result.code})${detail ? `: ${detail}` : ''}`);
    }
}

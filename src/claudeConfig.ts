import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { MCP_SERVER_NAME } from './config';

export interface ServerEndpoint {
    url: string;
    token?: string;
}

export interface McpJsonEntry {
    type: 'http';
    url: string;
    headers?: Record<string, string>;
}

export function buildMcpJsonEntry(endpoint: ServerEndpoint): McpJsonEntry {
    const entry: McpJsonEntry = { type: 'http', url: endpoint.url };
    if (endpoint.token) {
        entry.headers = { Authorization: `Bearer ${endpoint.token}` };
    }
    return entry;
}

export function buildClaudeAddCommand(endpoint: ServerEndpoint): string {
    const header = endpoint.token ? ` --header "Authorization: Bearer ${endpoint.token}"` : '';
    return `claude mcp add --transport http ${MCP_SERVER_NAME} ${endpoint.url}${header}`;
}

async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
    let text: string;
    try {
        text = await fs.readFile(file, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
        }
        throw err;
    }
    if (!text.trim()) {
        return {};
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${file} does not contain a JSON object`);
    }
    return parsed as Record<string, unknown>;
}

export interface WriteResult {
    file: string;
    created: boolean;
    changed: boolean;
}

/**
 * Upserts `mcpServers["vscode-java"]` in `<root>/.mcp.json`, keeping all other content.
 * With `onlyIfPresent`, does nothing unless the entry already exists.
 */
export async function upsertMcpJson(root: string, endpoint: ServerEndpoint, onlyIfPresent = false): Promise<WriteResult | undefined> {
    const file = path.join(root, '.mcp.json');
    const existing = await readJsonObject(file);
    const doc = existing ?? {};
    const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {}) as Record<string, unknown>;
    if (onlyIfPresent && !(MCP_SERVER_NAME in servers)) {
        return undefined;
    }
    const entry = buildMcpJsonEntry(endpoint);
    const changed = JSON.stringify(servers[MCP_SERVER_NAME]) !== JSON.stringify(entry);
    if (changed) {
        servers[MCP_SERVER_NAME] = entry;
        doc.mcpServers = servers;
        await fs.writeFile(file, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    }
    return { file, created: existing === undefined, changed };
}

/** True if `<root>` is a git work tree whose .gitignore does not mention .mcp.json. */
export async function mcpJsonNeedsGitignore(root: string): Promise<boolean> {
    try {
        await fs.stat(path.join(root, '.git'));
    } catch {
        return false;
    }
    let gitignore = '';
    try {
        gitignore = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
    } catch {
        // no .gitignore yet
    }
    return !gitignore.split(/\r?\n/).some(l => /^\/?\.mcp\.json\s*$/.test(l.trim()));
}

export async function addMcpJsonToGitignore(root: string): Promise<void> {
    const file = path.join(root, '.gitignore');
    let content = '';
    try {
        content = await fs.readFile(file, 'utf8');
    } catch {
        // created below
    }
    const prefix = content && !content.endsWith('\n') ? '\n' : '';
    await fs.writeFile(file, `${content}${prefix}# Contains a local bearer token (vscode-java-mcp)\n.mcp.json\n`, 'utf8');
}

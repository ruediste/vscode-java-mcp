import { buildClaudeAddCommand, ServerEndpoint } from './claudeConfig';
import { MCP_SERVER_NAME } from './config';

/** A way to connect an AI agent by hand. The user copies `content` and puts it where `instructions` says. */
export interface AgentSetup {
    label: string;
    description: string;
    instructions: string;
    /** Configuration file, relative to the workspace folder. */
    file?: string;
    content(endpoint: ServerEndpoint): string;
}

function headers(endpoint: ServerEndpoint): { headers?: Record<string, string> } {
    return endpoint.token ? { headers: { Authorization: `Bearer ${endpoint.token}` } } : {};
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

const mergeHint = 'If the file already has content, merge the entry into it.';

export const AGENT_SETUPS: AgentSetup[] = [
    {
        label: 'Claude Code',
        description: 'command for a terminal',
        instructions: 'Run the command in the project folder.',
        content: buildClaudeAddCommand,
    },
    {
        label: 'GitHub Copilot CLI',
        description: '.mcp.json',
        file: '.mcp.json',
        instructions: mergeHint,
        content: e => json({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: e.url, ...headers(e), tools: ['*'] } } }),
    },
    {
        label: 'OpenAI Codex',
        description: '.codex/config.toml',
        file: '.codex/config.toml',
        instructions: `${mergeHint} Codex reads it only in trusted projects.`,
        // JSON strings are valid TOML strings.
        content: e =>
            `[mcp_servers.${MCP_SERVER_NAME}]\nurl = ${JSON.stringify(e.url)}\n` +
            (e.token ? `http_headers = { Authorization = ${JSON.stringify(`Bearer ${e.token}`)} }\n` : ''),
    },
    {
        label: 'Gemini CLI',
        description: '.gemini/settings.json',
        file: '.gemini/settings.json',
        instructions: mergeHint,
        content: e => json({ mcpServers: { [MCP_SERVER_NAME]: { httpUrl: e.url, ...headers(e) } } }),
    },
    {
        label: 'opencode',
        description: 'opencode.json',
        file: 'opencode.json',
        instructions: mergeHint,
        content: e => json({ $schema: 'https://opencode.ai/config.json', mcp: { servers: { [MCP_SERVER_NAME]: { type: 'remote', url: e.url, oauth: false, ...headers(e) } } } }),
    },
    {
        label: 'Other agent: JSON configuration',
        description: 'the format most agents use',
        instructions: "Add it to the agent's MCP configuration. Some agents use other names for 'mcpServers' or 'url'.",
        content: e => json({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: e.url, ...headers(e) } } }),
    },
    {
        label: 'Other agent: let the agent do it',
        description: 'prompt to paste into the chat',
        instructions: 'Paste it into the chat with the agent. It contains the access token of the server.',
        content: e =>
            `Add the following MCP server to your own MCP configuration, for this project only. Look up the configuration format in your documentation if you are not sure.\n\n` +
            `- Name: ${MCP_SERVER_NAME}\n- Transport: Streamable HTTP\n- URL: ${e.url}\n` +
            (e.token ? `- HTTP header: Authorization: Bearer ${e.token}\n` : '') +
            `\nThe header contains a secret: do not commit it to version control. Tell me how to reload your MCP servers when you are done.\n`,
    },
];

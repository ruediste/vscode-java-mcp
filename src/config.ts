import * as vscode from 'vscode';

export const CONFIG_SECTION = 'vscodeJavaMcp';
export const MCP_SERVER_NAME = 'vscode-java';

export interface JavaMcpConfig {
    port: number;
    autoStart: boolean;
    requireAuth: boolean;
    autoRegisterClaude: boolean;
    autoRegisterCopilot: boolean;
    claudePath: string;
}

export function readConfig(): JavaMcpConfig {
    const c = vscode.workspace.getConfiguration(CONFIG_SECTION);
    return {
        port: c.get<number>('port', 0),
        autoStart: c.get<boolean>('autoStart', true),
        requireAuth: c.get<boolean>('requireAuth', true),
        autoRegisterClaude: c.get<boolean>('autoRegisterClaude', true),
        autoRegisterCopilot: c.get<boolean>('autoRegisterCopilot', true),
        claudePath: c.get<string>('claudePath', ''),
    };
}

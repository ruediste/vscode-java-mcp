import * as vscode from 'vscode';
import { generateToken } from './auth';
import {
    addMcpJsonToGitignore,
    buildClaudeAddCommand,
    mcpJsonNeedsGitignore,
    ServerEndpoint,
    upsertMcpJson,
} from './claudeConfig';
import { CONFIG_SECTION, readConfig } from './config';
import { JavaMcpHttpServer } from './mcpServer';

const LAST_PORT_KEY = 'vscodeJavaMcp.lastPort';

export interface ServerInfo {
    running: boolean;
    port?: number;
    url?: string;
    token?: string;
    requireAuth: boolean;
}

/** Public API returned from activate(); used by the integration tests. */
export interface JavaMcpApi {
    getServerInfo(): ServerInfo;
    start(): Promise<void>;
    stop(): Promise<void>;
}

class ServerController implements vscode.Disposable {
    private server?: JavaMcpHttpServer;
    private token?: string;
    private requireAuth = true;
    private readonly statusBar: vscode.StatusBarItem;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly output: vscode.LogOutputChannel,
    ) {
        this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this.statusBar.command = 'vscodeJavaMcp.showActions';
        this.updateStatusBar();
        this.statusBar.show();
    }

    get info(): ServerInfo {
        return {
            running: !!this.server,
            port: this.server?.port,
            url: this.server?.url,
            token: this.requireAuth ? this.token : undefined,
            requireAuth: this.requireAuth,
        };
    }

    get endpoint(): ServerEndpoint | undefined {
        return this.server ? { url: this.server.url, token: this.requireAuth ? this.token : undefined } : undefined;
    }

    private workspaceKey(): string {
        const ws = vscode.workspace.workspaceFile ?? vscode.workspace.workspaceFolders?.[0]?.uri;
        return `token:${ws?.toString() ?? 'no-workspace'}`;
    }

    /** The token is kept per workspace in SecretStorage, so .mcp.json stays valid across restarts. */
    private async getToken(): Promise<string> {
        const key = this.workspaceKey();
        let token = await this.context.secrets.get(key);
        if (!token) {
            token = generateToken();
            await this.context.secrets.store(key, token);
        }
        return token;
    }

    async start(): Promise<void> {
        if (this.server) {
            return;
        }
        const config = readConfig();
        this.requireAuth = config.requireAuth;
        this.token = await this.getToken();
        const lastPort = this.context.workspaceState.get<number>(LAST_PORT_KEY);
        const preferredPort = config.port || lastPort || 0;

        const create = (port: number) =>
            new JavaMcpHttpServer({
                port,
                token: this.token!,
                requireAuth: config.requireAuth,
                workspaceName: vscode.workspace.name ?? 'untitled',
                log: msg => this.output.info(msg),
            });

        let server = create(preferredPort);
        try {
            await server.start();
        } catch (err) {
            const inUse = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
            if (!inUse || config.port) {
                throw err;
            }
            this.output.info(`Port ${preferredPort} in use, picking a free port`);
            server = create(0);
            await server.start();
        }
        this.server = server;
        await this.context.workspaceState.update(LAST_PORT_KEY, server.port);
        this.updateStatusBar();

        if (config.autoUpdateMcpJson) {
            await this.autoUpdateMcpJson();
        }
    }

    async stop(): Promise<void> {
        const server = this.server;
        this.server = undefined;
        await server?.stop();
        this.updateStatusBar();
    }

    async restart(): Promise<void> {
        await this.stop();
        await this.start();
    }

    private async autoUpdateMcpJson(): Promise<void> {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const endpoint = this.endpoint;
        if (!root || !endpoint) {
            return;
        }
        try {
            const result = await upsertMcpJson(root, endpoint, true);
            if (result?.changed) {
                this.output.info(`Updated ${result.file}`);
            }
        } catch (err) {
            this.output.warn(`Could not update .mcp.json: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    async writeMcpJson(): Promise<void> {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) {
            void vscode.window.showErrorMessage('Java MCP: open a workspace folder first.');
            return;
        }
        const endpoint = await this.ensureRunning();
        if (!endpoint) {
            return;
        }
        const result = await upsertMcpJson(root, endpoint);
        const action = result?.created ? 'Created' : 'Updated';
        if (endpoint.token && (await mcpJsonNeedsGitignore(root))) {
            const choice = await vscode.window.showWarningMessage(
                `${action} .mcp.json. It contains a local bearer token and should not be committed.`,
                'Add to .gitignore',
                'Ignore',
            );
            if (choice === 'Add to .gitignore') {
                await addMcpJsonToGitignore(root);
            }
        } else {
            void vscode.window.showInformationMessage(`Java MCP: ${action} .mcp.json. Claude Code started in this folder will connect to 'vscode-java'.`);
        }
    }

    async copyClaudeCommand(): Promise<void> {
        const endpoint = await this.ensureRunning();
        if (!endpoint) {
            return;
        }
        await vscode.env.clipboard.writeText(buildClaudeAddCommand(endpoint));
        void vscode.window.showInformationMessage("Java MCP: 'claude mcp add' command copied to the clipboard.");
    }

    private async ensureRunning(): Promise<ServerEndpoint | undefined> {
        if (!this.server) {
            try {
                await this.start();
            } catch (err) {
                this.reportError('start', err);
                return undefined;
            }
        }
        return this.endpoint;
    }

    async showActions(): Promise<void> {
        type Item = vscode.QuickPickItem & { run: () => Promise<void> };
        const items: Item[] = this.server
            ? [
                  { label: '$(copy) Copy claude mcp add command', run: () => this.copyClaudeCommand() },
                  { label: '$(json) Write .mcp.json', run: () => this.writeMcpJson() },
                  { label: '$(debug-restart) Restart server', run: () => this.restart() },
                  { label: '$(debug-stop) Stop server', run: () => this.stop() },
              ]
            : [{ label: '$(play) Start server', run: () => this.start() }];
        const pick = await vscode.window.showQuickPick(items, { title: this.server ? `Java MCP: ${this.server.url}` : 'Java MCP: stopped' });
        if (pick) {
            try {
                await pick.run();
            } catch (err) {
                this.reportError('run action', err);
            }
        }
    }

    reportError(what: string, err: unknown): void {
        const msg = err instanceof Error ? err.message : String(err);
        this.output.error(`Failed to ${what}: ${msg}`);
        void vscode.window.showErrorMessage(`Java MCP: failed to ${what}: ${msg}`);
    }

    private updateStatusBar(): void {
        if (this.server) {
            this.statusBar.text = `$(plug) Java MCP: :${this.server.port}`;
            this.statusBar.tooltip = `MCP server for Claude Code at ${this.server.url}`;
        } else {
            this.statusBar.text = '$(debug-disconnect) Java MCP';
            this.statusBar.tooltip = 'MCP server stopped';
        }
    }

    dispose(): void {
        this.statusBar.dispose();
        void this.stop();
    }
}

let controller: ServerController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<JavaMcpApi> {
    const output = vscode.window.createOutputChannel('Java MCP', { log: true });
    const ctl = new ServerController(context, output);
    controller = ctl;
    context.subscriptions.push(output, ctl);

    const register = (id: string, fn: () => Promise<void>, what: string) =>
        context.subscriptions.push(
            vscode.commands.registerCommand(id, async () => {
                try {
                    await fn();
                } catch (err) {
                    ctl.reportError(what, err);
                }
            }),
        );
    register('vscodeJavaMcp.startServer', () => ctl.start(), 'start the server');
    register('vscodeJavaMcp.stopServer', () => ctl.stop(), 'stop the server');
    register('vscodeJavaMcp.restartServer', () => ctl.restart(), 'restart the server');
    register('vscodeJavaMcp.copyClaudeCommand', () => ctl.copyClaudeCommand(), 'copy the command');
    register('vscodeJavaMcp.writeMcpJson', () => ctl.writeMcpJson(), 'write .mcp.json');
    register('vscodeJavaMcp.showActions', () => ctl.showActions(), 'show actions');

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            const affects = ['port', 'requireAuth'].some(k => e.affectsConfiguration(`${CONFIG_SECTION}.${k}`));
            if (affects && ctl.info.running) {
                ctl.restart().catch(err => ctl.reportError('restart the server', err));
            }
        }),
    );

    if (readConfig().autoStart) {
        try {
            await ctl.start();
        } catch (err) {
            ctl.reportError('start the server', err);
        }
    }

    return {
        getServerInfo: () => ctl.info,
        start: () => ctl.start(),
        stop: () => ctl.stop(),
    };
}

export async function deactivate(): Promise<void> {
    await controller?.stop();
    controller = undefined;
}

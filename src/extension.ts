import * as vscode from 'vscode';
import { AGENT_SETUPS, AgentSetup } from './agents';
import { generateToken } from './auth';
import { buildClaudeAddCommand, findClaude, registerWithClaude, ServerEndpoint } from './claudeConfig';
import { CONFIG_SECTION, MCP_SERVER_NAME, readConfig } from './config';
import { JavaMcpHttpServer } from './mcpServer';
import { initDocuments } from './tools/documents';
import { initDebugger } from './tools/debugSessions';
import { initTestResults } from './tools/debugTestResult';
import { initJavaBuild } from './tools/javaBuild';
import { initTagFilter } from './tools/tagFilter';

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
    /** Runs `claude mcp add` for every workspace folder. Resolves to false if the CLI was not found. */
    registerWithClaude(): Promise<boolean>;
}

class ServerController implements vscode.Disposable {
    private server?: JavaMcpHttpServer;
    private token?: string;
    private requireAuth = true;
    private readonly statusBar: vscode.StatusBarItem;
    private readonly endpointChanged = new vscode.EventEmitter<void>();
    readonly onDidChangeEndpoint = this.endpointChanged.event;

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

    /** The token is kept per workspace in SecretStorage, so the Claude Code registration stays valid across restarts. */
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

        if (config.autoRegisterClaude) {
            // In the background: the CLI takes a moment and must not delay activation.
            this.registerWithClaude(false).catch(err => this.output.warn(`Claude Code registration failed: ${err instanceof Error ? err.message : String(err)}`));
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

    /**
     * Registers the server with Claude Code (`claude mcp add`, local scope) for each workspace folder.
     * With `interactive`, reports the outcome in notifications; otherwise only logs.
     */
    async registerWithClaude(interactive: boolean): Promise<boolean> {
        const endpoint = interactive ? await this.ensureRunning() : this.endpoint;
        const folders = vscode.workspace.workspaceFolders ?? [];
        if (!endpoint || !folders.length) {
            return false;
        }
        const claude = await findClaude(readConfig().claudePath || undefined);
        if (!claude) {
            this.output.info("Claude Code CLI ('claude') not found; skipping registration.");
            if (interactive) {
                void vscode.window.showWarningMessage(
                    "Java MCP: the Claude Code CLI ('claude') was not found. Install Claude Code, or set vscodeJavaMcp.claudePath.",
                );
            }
            return false;
        }
        for (const folder of folders) {
            await registerWithClaude(claude, folder.uri.fsPath, endpoint);
            this.output.info(`Registered ${endpoint.url} with Claude Code for ${folder.uri.fsPath}`);
        }
        if (interactive) {
            void vscode.window.showInformationMessage("Java MCP: registered with Claude Code as 'vscode-java'.");
        }
        return true;
    }

    /** Copies the configuration for an agent chosen by the user, and offers to open the file it belongs into. */
    async connectAgent(): Promise<void> {
        const endpoint = await this.ensureRunning();
        if (!endpoint) {
            return;
        }
        const setup = await vscode.window.showQuickPick<AgentSetup>(AGENT_SETUPS, {
            title: 'Java MCP: Connect an AI agent',
            placeHolder: 'Copies the configuration for the agent to the clipboard',
        });
        if (!setup) {
            return;
        }
        await vscode.env.clipboard.writeText(setup.content(endpoint));
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (!setup.file || !folder) {
            void vscode.window.showInformationMessage(`Java MCP: copied to the clipboard. ${setup.instructions}`);
            return;
        }
        const open = `Open ${setup.file}`;
        const choice = await vscode.window.showInformationMessage(
            `Java MCP: configuration for ${setup.label} copied to the clipboard. Paste it into ${setup.file}. ${setup.instructions} ` +
                (endpoint.token ? 'It contains an access token, so do not commit it.' : ''),
            open,
        );
        if (choice === open) {
            await openOrCreate(vscode.Uri.joinPath(folder.uri, setup.file));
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
                  { label: '$(plug) Connect an AI agent...', run: () => this.connectAgent() },
                  { label: '$(copy) Copy claude mcp add command', run: () => this.copyClaudeCommand() },
                  { label: '$(sparkle) Register with Claude Code', run: async () => void (await this.registerWithClaude(true)) },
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
        this.endpointChanged.fire();
        if (this.server) {
            this.statusBar.text = `$(plug) Java MCP: :${this.server.port}`;
            this.statusBar.tooltip = `MCP server for AI agents at ${this.server.url}`;
        } else {
            this.statusBar.text = '$(debug-disconnect) Java MCP';
            this.statusBar.tooltip = 'MCP server stopped';
        }
    }

    dispose(): void {
        this.statusBar.dispose();
        this.endpointChanged.dispose();
        void this.stop();
    }
}

/** Opens the file in an editor. A missing file is only created when the user saves it. */
async function openOrCreate(uri: vscode.Uri): Promise<void> {
    const exists = await vscode.workspace.fs.stat(uri).then(
        () => true,
        () => false,
    );
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(exists ? uri : uri.with({ scheme: 'untitled' })));
}

/** Offers the server to the agents that use the MCP servers of VS Code, such as GitHub Copilot. */
function registerWithVsCode(ctl: ServerController, version: string): vscode.Disposable {
    const changed = new vscode.EventEmitter<void>();
    return vscode.Disposable.from(
        changed,
        ctl.onDidChangeEndpoint(() => changed.fire()),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.autoRegisterCopilot`)) {
                changed.fire();
            }
        }),
        vscode.lm.registerMcpServerDefinitionProvider('vscodeJavaMcp.server', {
            onDidChangeMcpServerDefinitions: changed.event,
            provideMcpServerDefinitions: () => {
                const endpoint = ctl.endpoint;
                if (!endpoint || !readConfig().autoRegisterCopilot) {
                    return [];
                }
                const headers: Record<string, string> = endpoint.token ? { Authorization: `Bearer ${endpoint.token}` } : {};
                return [new vscode.McpHttpServerDefinition(MCP_SERVER_NAME, vscode.Uri.parse(endpoint.url), headers, version)];
            },
        }),
    );
}

let controller: ServerController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<JavaMcpApi> {
    const output = vscode.window.createOutputChannel('Java MCP', { log: true });
    const ctl = new ServerController(context, output);
    controller = ctl;
    initTestResults(context.storageUri);
    context.subscriptions.push(output, ctl, initDocuments(), initJavaBuild(), initDebugger(), registerWithVsCode(ctl, String(context.extension.packageJSON.version)));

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
    register('vscodeJavaMcp.registerWithClaude', async () => void (await ctl.registerWithClaude(true)), 'register with Claude Code');
    register('vscodeJavaMcp.connectAgent', () => ctl.connectAgent(), 'connect an agent');
    register('vscodeJavaMcp.showActions', () => ctl.showActions(), 'show actions');

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            const affects = ['port', 'requireAuth'].some(k => e.affectsConfiguration(`${CONFIG_SECTION}.${k}`));
            if (affects && ctl.info.running) {
                ctl.restart().catch(err => ctl.reportError('restart the server', err));
            }
        }),
    );

    try {
        await initTagFilter(context.workspaceState);
    } catch (err) {
        ctl.reportError('restore the java.test settings after an interrupted test run', err);
    }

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
        registerWithClaude: () => ctl.registerWithClaude(false),
    };
}

export async function deactivate(): Promise<void> {
    await controller?.stop();
    controller = undefined;
}

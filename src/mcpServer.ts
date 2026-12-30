import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { isAllowedHost, isAllowedOrigin, verifyBearer } from './auth';
import { cancelCall } from './tools/calls';
import { registerCodeActionTools } from './tools/codeActions';
import { registerDebuggerTools } from './tools/debugger';
import { registerDeleteTool } from './tools/deleteSymbol';
import { registerDiagnosticsTool } from './tools/diagnostics';
import { registerFormatTool } from './tools/format';
import { registerNavigationTools } from './tools/navigation';
import { registerProjectsTool } from './tools/projects';
import { registerRefactorTools } from './tools/refactorTools';
import { registerTestRunnerTool } from './tools/testRunner';

export const SERVER_VERSION = '0.5.2';

export interface McpServerOptions {
    port: number;
    token: string;
    requireAuth: boolean;
    workspaceName: string;
    log?: (message: string) => void;
}

/** Builds a fresh McpServer instance. Called once per request (stateless). */
export function createJavaMcpServer(): McpServer {
    const server = new McpServer(
        { name: 'vscode-java', version: SERVER_VERSION },
        {
            instructions:
                'Live Java tooling from the VS Code instance that has this workspace open. ' +
                'Use get_java_diagnostics to check for compile errors after editing Java files (faster than a CLI build; pass the edited files in changedFiles), ' +
                'run_java_tests to run JUnit tests through VS Code (pass several test classes in filePaths in one call), ' +
                "and format_java_files to format the Java files you edited with the user's formatter settings. " +
                'Call reload_java_projects after adding, moving or renaming modules, which the language server does not notice by itself. ' +
                'Prefer rename_java_symbol, move_java_files and find_java_references to text search and replace, ' +
                'list_java_code_actions and apply_java_code_action for quick fixes and generated code, ' +
                'search_java_types to find classes by a part of their name, and get_java_source to look up the API of libraries and the JDK. ' +
                'Delete unused code with delete_java_symbol, which checks that nothing uses it. ' +
                'To find out why code misbehaves, start_java_debugging runs a test or program up to a breakpoint or exception and returns the stack and variables in one call.',
        },
    );
    registerDiagnosticsTool(server);
    registerProjectsTool(server);
    registerFormatTool(server);
    registerTestRunnerTool(server);
    registerRefactorTools(server);
    registerDeleteTool(server);
    registerCodeActionTools(server);
    registerNavigationTools(server);
    registerDebuggerTools(server);
    server.server.setNotificationHandler('notifications/cancelled', ({ params }) => {
        if (params.requestId !== undefined) {
            cancelCall(params.requestId);
        }
    });
    return server;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data).toString(), ...headers });
    res.end(data);
}

/** Local HTTP MCP server bound to 127.0.0.1, serving `/mcp` and `/health`. */
export class JavaMcpHttpServer {
    private httpServer?: http.Server;
    private mcpHandler?: ReturnType<typeof createMcpHandler>;
    private actualPort = 0;

    constructor(private readonly options: McpServerOptions) {}

    get port(): number {
        return this.actualPort;
    }

    get url(): string {
        return `http://127.0.0.1:${this.actualPort}/mcp`;
    }

    async start(): Promise<number> {
        const log = this.options.log ?? (() => undefined);
        const mcpHandler = createMcpHandler(() => createJavaMcpServer(), {
            legacy: 'stateless',
            // Claude Code gives up if a response has not started after 60 seconds, so it must not wait for the tool to finish.
            responseMode: 'sse',
            onerror: err => log(`MCP error: ${err.message}`),
            logger: {
                debug: () => undefined,
                warn: (...args: unknown[]) => log(args.map(String).join(' ')),
            },
        });
        this.mcpHandler = mcpHandler;
        const nodeHandler = toNodeHandler(mcpHandler, { onerror: err => log(`MCP adapter error: ${err.message}`) });

        const server = http.createServer((req, res) => {
            this.handle(req, res, nodeHandler).catch(err => {
                log(`Request failed: ${err instanceof Error ? err.stack : String(err)}`);
                if (!res.headersSent) {
                    sendJson(res, 500, { error: 'Internal server error' });
                } else {
                    res.end();
                }
            });
        });
        this.httpServer = server;

        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.options.port, '127.0.0.1', () => {
                server.off('error', reject);
                resolve();
            });
        });
        this.actualPort = (server.address() as AddressInfo).port;
        log(`MCP server listening on ${this.url}`);
        return this.actualPort;
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse, nodeHandler: ReturnType<typeof toNodeHandler>): Promise<void> {
        if (!isAllowedHost(req.headers.host, this.actualPort)) {
            sendJson(res, 403, { error: 'Forbidden: invalid Host header' });
            return;
        }
        if (!isAllowedOrigin(req.headers.origin)) {
            sendJson(res, 403, { error: 'Forbidden: invalid Origin header' });
            return;
        }
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

        if (pathname === '/health') {
            if (req.method !== 'GET') {
                sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
                return;
            }
            sendJson(res, 200, { status: 'ok', workspace: this.options.workspaceName });
            return;
        }

        if (pathname === '/mcp') {
            if (this.options.requireAuth && !verifyBearer(req.headers.authorization, this.options.token)) {
                sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
                return;
            }
            await nodeHandler(req, res);
            return;
        }

        sendJson(res, 404, { error: 'Not found' });
    }

    async stop(): Promise<void> {
        const server = this.httpServer;
        this.httpServer = undefined;
        await this.mcpHandler?.close().catch(() => undefined);
        this.mcpHandler = undefined;
        if (!server) {
            return;
        }
        await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    }
}

import * as vscode from 'vscode';
import type { JavaMcpApi } from '../../src/extension';

export const EXTENSION_ID = 'ruediste.vscode-java-mcp';

export async function getApi(): Promise<JavaMcpApi> {
    const ext = vscode.extensions.getExtension<JavaMcpApi>(EXTENSION_ID);
    if (!ext) {
        throw new Error(`Extension ${EXTENSION_ID} not found`);
    }
    const api = await ext.activate();
    await api.start();
    return api;
}

let nextId = 1;

/** Sends one JSON-RPC request to the MCP endpoint and returns the parsed response (JSON or SSE). */
export async function mcpRequest(
    url: string,
    token: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    options: { id?: number; notification?: boolean; signal?: AbortSignal } = {},
): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-11-25',
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...(options.notification ? {} : { id: options.id ?? nextId++ }), method, params }),
        signal: options.signal,
    });
    const text = await res.text();
    let body: any = undefined;
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        const dataLines = text
            .split(/\r?\n/)
            .filter(l => l.startsWith('data:'))
            .map(l => l.slice(5).trim());
        const messages = dataLines.map(d => JSON.parse(d));
        body = messages.find(m => 'result' in m || 'error' in m);
    } else if (text) {
        body = JSON.parse(text);
    }
    return { status: res.status, body };
}

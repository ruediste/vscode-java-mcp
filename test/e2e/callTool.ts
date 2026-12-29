import * as assert from 'node:assert';
import { getApi, mcpRequest } from '../suite/helpers';

export async function callToolText(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const info = (await getApi()).getServerInfo();
    const { status, body } = await mcpRequest(info.url!, info.token, 'tools/call', { name, arguments: args });
    assert.strictEqual(status, 200, JSON.stringify(body));
    return { text: body.result.content[0].text, isError: !!body.result.isError };
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
    return JSON.parse((await callToolText(name, args)).text);
}

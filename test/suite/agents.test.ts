import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { AGENT_SETUPS } from '../../src/agents';
import { EXTENSION_ID, getApi } from './helpers';

const URL = 'http://127.0.0.1:5/mcp';

suite('connecting agents', () => {
    const content = (label: string, token?: string) => AGENT_SETUPS.find(a => a.label.includes(label))!.content({ url: URL, token });

    test('creates the configuration for each agent', () => {
        const headers = { Authorization: 'Bearer t' };
        assert.deepStrictEqual(JSON.parse(content('Copilot', 't')), { mcpServers: { 'vscode-java': { type: 'http', url: URL, headers, tools: ['*'] } } });
        assert.deepStrictEqual(JSON.parse(content('Gemini', 't')), { mcpServers: { 'vscode-java': { httpUrl: URL, headers } } });
        assert.deepStrictEqual(JSON.parse(content('opencode', 't')).mcp, { servers: { 'vscode-java': { type: 'remote', url: URL, oauth: false, headers } } });
        assert.deepStrictEqual(JSON.parse(content('JSON', 't')), { mcpServers: { 'vscode-java': { type: 'http', url: URL, headers } } });
        assert.strictEqual(content('Codex', 't'), `[mcp_servers.vscode-java]\nurl = "${URL}"\nhttp_headers = { Authorization = "Bearer t" }\n`);
        for (const setup of AGENT_SETUPS) {
            assert.match(setup.content({ url: URL, token: 'secret' }), /Bearer secret/, setup.label);
        }
    });

    test('omits the header without authentication', () => {
        for (const setup of AGENT_SETUPS) {
            assert.ok(setup.content({ url: URL }).includes(URL), setup.label);
            assert.doesNotMatch(setup.content({ url: URL }), /Authorization|undefined/, setup.label);
        }
    });

    test('offers the tools to the agents in VS Code', async () => {
        await getApi();
        const hasTool = () => vscode.lm.tools.some(t => t.name.includes('run_java_tests'));
        for (let i = 0; i < 50 && !hasTool(); i++) {
            await vscode.commands.executeCommand('workbench.mcp.startServer', `${EXTENSION_ID}/vscode-java`);
            await new Promise(r => setTimeout(r, 200));
        }
        assert.ok(hasTool(), vscode.lm.tools.map(t => t.name).join(', '));
    });
});

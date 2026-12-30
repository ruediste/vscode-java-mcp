import * as assert from 'node:assert';
import * as http from 'node:http';
import { getApi, mcpRequest } from './helpers';

function rawRequest(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
            res.resume();
            resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
    });
}

suite('MCP HTTP server', () => {
    test('listens on 127.0.0.1 and answers /health', async () => {
        const api = await getApi();
        const info = api.getServerInfo();
        assert.ok(info.running);
        assert.match(info.url!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

        const res = await fetch(`http://127.0.0.1:${info.port}/health`);
        assert.strictEqual(res.status, 200);
        const body = (await res.json()) as { status: string; workspace: string };
        assert.strictEqual(body.status, 'ok');
        assert.strictEqual(typeof body.workspace, 'string');
    });

    test('rejects missing and invalid bearer tokens with 401', async () => {
        const info = (await getApi()).getServerInfo();
        assert.strictEqual((await mcpRequest(info.url!, undefined, 'tools/list')).status, 401);
        assert.strictEqual((await mcpRequest(info.url!, 'wrong-token', 'tools/list')).status, 401);
    });

    test('rejects foreign Host and Origin headers with 403', async () => {
        const info = (await getApi()).getServerInfo();
        assert.strictEqual(await rawRequest(info.port!, '/health', { Host: `evil.example:${info.port}` }), 403);
        assert.strictEqual(await rawRequest(info.port!, '/health', { Origin: 'https://evil.example' }), 403);
    });

    test('lists the tools for an authenticated client', async () => {
        const info = (await getApi()).getServerInfo();
        const { status, body } = await mcpRequest(info.url!, info.token, 'tools/list');
        assert.strictEqual(status, 200, JSON.stringify(body));
        const names = (body.result.tools as Array<{ name: string }>).map(t => t.name).sort();
        assert.deepStrictEqual(names, [
            'apply_java_code_action',
            'continue_java_debugging',
            'delete_java_symbol',
            'find_java_references',
            'format_java_files',
            'get_java_debug_state',
            'get_java_diagnostics',
            'get_java_source',
            'list_java_code_actions',
            'move_java_files',
            'reload_java_projects',
            'rename_java_symbol',
            'run_java_tests',
            'search_java_types',
            'set_java_breakpoints',
            'start_java_debugging',
            'stop_java_debugging',
        ]);
    });

    test('streams the responses of tools', async () => {
        const info = (await getApi()).getServerInfo();
        // A stream starts within 15 seconds, with a comment that keeps it alive. A JSON response only starts when the tool has
        // finished, and Claude Code gives up after 60 seconds. This is a request of the protocol version that it uses.
        const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
        const res = await fetch(info.url!, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                Authorization: `Bearer ${info.token}`,
                'MCP-Protocol-Version': '2026-07-28',
                'Mcp-Method': 'tools/call',
                'Mcp-Name': 'get_java_diagnostics',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_java_diagnostics', arguments: {}, _meta: meta } }),
        });
        const text = await res.text();
        assert.strictEqual(res.status, 200, text);
        assert.match(res.headers.get('content-type')!, /text\/event-stream/);
        assert.match(text, /totalErrors/);
    });

    test('refuses a tag filter when Test Runner for Java is missing', async () => {
        const info = (await getApi()).getServerInfo();
        const { body } = await mcpRequest(info.url!, info.token, 'tools/call', { name: 'run_java_tests', arguments: { tags: ['fast'] } });
        const summary = JSON.parse(body.result.content[0].text);
        assert.strictEqual(summary.status, 'noTests');
        assert.deepStrictEqual(summary.tags, ['fast']);
        assert.match(summary.note, /requires the Test Runner for Java/);
    });

    test('checks filePaths before running tests', async () => {
        const info = (await getApi()).getServerInfo();
        const hello = 'src/main/java/com/example/Hello.java';
        const cases: [Record<string, unknown>, RegExp][] = [
            [{ filePaths: [hello], filePath: hello }, /either filePath or filePaths/],
            [{ filePaths: [hello, 'src'] }, /must be \.java files: \S*src\. /],
            [{ filePaths: [hello, 'NoSuchTest.java'] }, /No such file: \S*NoSuchTest\.java\. /],
        ];
        for (const [args, note] of cases) {
            const { body } = await mcpRequest(info.url!, info.token, 'tools/call', { name: 'run_java_tests', arguments: args });
            const summary = JSON.parse(body.result.content[0].text);
            assert.strictEqual(summary.status, 'noTests');
            assert.match(summary.note, note);
        }
    });

    test('stops and frees the port', async () => {
        const api = await getApi();
        const port = api.getServerInfo().port!;
        await api.stop();
        assert.strictEqual(api.getServerInfo().running, false);
        await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
        await api.start();
        assert.ok(api.getServerInfo().running);
    });
});

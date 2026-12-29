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
            'rename_java_symbol',
            'run_java_tests',
            'search_java_types',
            'set_java_breakpoints',
            'start_java_debugging',
            'stop_java_debugging',
        ]);
    });

    test('refuses a tag filter when Test Runner for Java is missing', async () => {
        const info = (await getApi()).getServerInfo();
        const { body } = await mcpRequest(info.url!, info.token, 'tools/call', { name: 'run_java_tests', arguments: { tags: ['fast'] } });
        const summary = JSON.parse(body.result.content[0].text);
        assert.strictEqual(summary.status, 'noTests');
        assert.deepStrictEqual(summary.tags, ['fast']);
        assert.match(summary.note, /requires the Test Runner for Java/);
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

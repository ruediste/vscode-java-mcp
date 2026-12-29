import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getApi, mcpRequest } from '../suite/helpers';

async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
    const info = (await getApi()).getServerInfo();
    const { status, body } = await mcpRequest(info.url!, info.token, 'tools/call', { name, arguments: args });
    assert.strictEqual(status, 200, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Entry point called by @vscode/test-electron inside the extension host. */
export async function run(): Promise<void> {
    const project = process.env.JAVA_MCP_E2E_PROJECT!;

    // 1. Tests: retry until the Java language server has imported the project and discovered tests.
    let summary: any;
    const deadline = Date.now() + 5 * 60_000;
    do {
        summary = await callTool('run_java_tests', { scope: 'all', timeoutSeconds: 120 });
        console.log('run_java_tests:', JSON.stringify(summary));
        if (summary.total > 0) {
            break;
        }
        await sleep(5000);
    } while (Date.now() < deadline);
    assert.strictEqual(summary.resultSource, 'vscode');
    assert.strictEqual(summary.passed, 1);
    assert.strictEqual(summary.failed, 1);
    assert.ok(summary.failures[0].file?.endsWith('.java'));
    assert.ok(summary.failures[0].line > 0);

    // 2. Diagnostics: introduce a compile error and read it back.
    const broken = path.join(project, 'src', 'main', 'java', 'com', 'example', 'Broken.java');
    await fs.writeFile(broken, 'package com.example;\n\npublic class Broken {\n    int x = "not an int";\n}\n');
    try {
        let report: any;
        for (let i = 0; i < 30; i++) {
            report = await callTool('get_java_diagnostics', { filePath: broken, severity: 'error', settleMs: 1000 });
            console.log('get_java_diagnostics:', JSON.stringify(report));
            if (report.totalErrors > 0) {
                break;
            }
            await sleep(2000);
        }
        assert.ok(report.totalErrors >= 1);
        assert.strictEqual(report.diagnostics[0].line, 4);
    } finally {
        await fs.rm(broken, { force: true });
    }
    console.log('E2E PASSED');
}

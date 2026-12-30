import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { callTool } from './callTool';

const pom = (name: string, content = '') =>
    `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>modules</groupId><artifactId>modules-${name}</artifactId><version>1</version>` +
    `<properties><maven.compiler.release>17</maven.compiler.release></properties>${content}</project>\n`;
const parent = (...modules: string[]) => pom('parent', `<packaging>pom</packaging><modules>${modules.map(m => `<module>${m}</module>`).join('')}</modules>`);
const DEPENDENCY = '<dependencies><dependency><groupId>modules</groupId><artifactId>modules-core</artifactId><version>1</version></dependency></dependencies>';

/** Turns a Maven project into one with modules, changes the modules, and turns it back. */
export async function checkProjects(project: string): Promise<void> {
    const root = path.join(project, 'modules');
    const rootPom = path.join(project, 'pom.xml');
    const rootPomBefore = await fs.readFile(rootPom, 'utf8');
    const write = async (file: string, text: string) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), text);
    };
    const reload = async (args = {}, notImported?: string[]) => {
        const start = Date.now();
        const report = await callTool('reload_java_projects', args);
        console.log('reload_java_projects', JSON.stringify(args), Date.now() - start, JSON.stringify(report));
        assert.deepStrictEqual(report.notImported, notImported);
        return report;
    };
    const user = path.join(root, 'desktop/src/main/java/desktop/User.java');
    const diagnostics = () => callTool('get_java_diagnostics', { severity: 'error', changedFiles: [user] });
    try {
        await vscode.extensions.getExtension('redhat.java')!.activate().then(api => api.serverReady());
        await reload(); // The initial import may still be running.
        await write('old/pom.xml', pom('old'));
        await write('old/src/main/java/core/Core.java', 'package core;\npublic class Core {}\n');
        await write('pom.xml', parent('old'));
        // The parent doesn't list the modules yet.
        assert.deepStrictEqual((await reload({}, ['modules', 'modules/old'])).added, []);
        await fs.writeFile(rootPom, rootPomBefore.replace('</version>', '</version><packaging>pom</packaging><modules><module>modules</module></modules>'));
        assert.deepStrictEqual((await reload()).added, ['modules', 'modules/old']);

        // One module becomes two.
        await fs.rename(path.join(root, 'old'), path.join(root, 'core'));
        await write('core/pom.xml', pom('core'));
        await write('desktop/pom.xml', pom('desktop'));
        await write('desktop/src/main/java/desktop/User.java', 'package desktop;\nclass User { core.Core core; }\n');
        await write('pom.xml', parent('core', 'desktop'));
        const before = await diagnostics();
        console.log('diagnostics of a new module:', JSON.stringify(before));
        assert.match(before.note, /NOT checked: .*modules\/desktop.*reload_java_projects/);
        const split = await reload();
        assert.deepStrictEqual(split.added, ['modules/core', 'modules/desktop']);
        assert.ok(!split.projects.includes('modules/old')); // Often gone before the reload.
        const unresolved = await diagnostics();
        assert.ok(unresolved.totalErrors > 0, JSON.stringify(unresolved));
        assert.doesNotMatch(unresolved.note ?? '', /NOT checked/);

        // A new dependency of a known module.
        await write('desktop/pom.xml', pom('desktop', DEPENDENCY));
        await reload();
        const resolved = await diagnostics();
        assert.strictEqual(resolved.totalErrors, 0, JSON.stringify(resolved));

        const restarted = await reload({ restart: true });
        assert.ok(restarted.projects.includes('modules/desktop'));
        await fs.writeFile(user, 'package desktop;\nclass User { core.Core core; Missing m; }\n');
        // The server can miss changes shortly after a restart. The note says so, and asking again helps.
        let broken = await diagnostics();
        for (let i = 0; i < 8 && !broken.totalErrors; i++) {
            console.log('diagnostics incomplete after the restart:', JSON.stringify(broken));
            assert.match(broken.note, /a moment ago/);
            await new Promise(r => setTimeout(r, 5000));
            broken = await diagnostics();
        }
        console.log('diagnostics after the restart:', JSON.stringify(broken));
        assert.strictEqual(broken.totalErrors, 1);
    } finally {
        await fs.writeFile(rootPom, rootPomBefore);
        await fs.rm(root, { recursive: true, force: true });
    }
    const cleaned = await reload();
    assert.ok(!cleaned.projects.some((p: string) => p.startsWith('modules')), JSON.stringify(cleaned));
    // The tests of the project itself are found again.
    const summary = await callTool('run_java_tests', { scope: 'all' });
    assert.ok(summary.total > 0, JSON.stringify(summary));
    console.log('projects OK');
}

/** Entry point to run only these checks. */
export async function run(): Promise<void> {
    await checkProjects(process.env.JAVA_MCP_E2E_PROJECT!);
}

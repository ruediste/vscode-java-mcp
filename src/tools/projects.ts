import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import * as z from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { changedBuildFiles, projectsReloaded, updateDiagnostics, waitForChanges } from './javaBuild';
import { inTime } from './documents';
import { JAVA_EXTENSION, javaServerReady } from './javaExtension';
import { isIgnored } from './newFolders';

/**
 * The Java language server doesn't import modules that are added to a Maven project while it runs, whatever the setting
 * java.configuration.updateBuildConfiguration says. Files in such modules have no diagnostics, as if they had no errors.
 */

const BUILD_FILE_NAMES = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
const LIST_TIMEOUT_MS = 5000;
const MAX_BUILD_FILES = 1000;

interface JavaExtensionApi {
    onDidProjectsImport?: vscode.Event<unknown>;
}

const buildFileIn = (folder: string) => BUILD_FILE_NAMES.map(n => path.join(folder, n)).find(f => fs.existsSync(f));

const workspacePath = (file: string) => vscode.workspace.asRelativePath(file);

/** The folders of the imported projects in the workspace, including parent projects without Java code. */
async function importedProjects(): Promise<string[]> {
    const uris = await inTime(
        Promise.resolve(
            vscode.commands.executeCommand<string[] | undefined>('java.execute.workspaceCommand', 'java.project.getAll', JSON.stringify({ includeNonJava: true })),
        ),
        LIST_TIMEOUT_MS,
        'The Java language server does not respond.',
    );
    return (uris ?? [])
        .map(u => vscode.Uri.parse(u))
        .filter(u => vscode.workspace.getWorkspaceFolder(u))
        .map(u => path.resolve(u.fsPath))
        .sort();
}

/** The folder of the project that the file belongs to according to the build files, if there is one in the workspace. */
export function projectFolderOf(file: string, root: string): string | undefined {
    for (let folder = path.dirname(file); folder === root || folder.startsWith(root + path.sep); folder = path.dirname(folder)) {
        if (buildFileIn(folder)) {
            return folder;
        }
    }
    return undefined;
}

/** Returns a note if the files, or build files changed lately, belong to projects that are not imported. */
export async function describeNotImported(files: string[]): Promise<string | undefined> {
    const folders = new Set<string>();
    for (const file of [...files, ...changedBuildFiles().filter(f => !isIgnored(workspacePath(f)))]) {
        const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath;
        const folder = root && fs.existsSync(file) ? projectFolderOf(file, root) : undefined;
        if (folder) {
            folders.add(folder);
        }
    }
    if (!folders.size || !vscode.extensions.getExtension(JAVA_EXTENSION)) {
        return undefined;
    }
    const imported = await importedProjects().catch(() => undefined);
    const missing = imported ? [...folders].filter(f => !imported.includes(f)) : [];
    return missing.length
        ? `The Java language server has not imported these projects, so their files are NOT checked: ${missing.map(workspacePath).join(', ')}. Call reload_java_projects. If that does not help, check that the parent project lists them as modules.`
        : undefined;
}

async function foldersNotImported(imported: string[]): Promise<string[]> {
    const found = await vscode.workspace.findFiles(`**/{${BUILD_FILE_NAMES.join(',')}}`, undefined, MAX_BUILD_FILES);
    const folders = found.filter(u => !isIgnored(workspacePath(u.fsPath))).map(u => path.dirname(u.fsPath));
    return [...new Set(folders)].filter(f => !imported.includes(f)).sort();
}

export interface ReloadReport {
    projects: string[];
    /** Compared to the state before. Missing if the server did not tell that state. */
    added?: string[];
    removed?: string[];
    /** Folders with a build file that did not become a project, for example because the parent does not list them as modules. */
    notImported?: string[];
    note?: string;
}

async function reloadProjects(restart: boolean, timeoutMs: number): Promise<ReloadReport> {
    const extension = vscode.extensions.getExtension<JavaExtensionApi>(JAVA_EXTENSION);
    if (!extension) {
        throw new Error(`The Java extension (${JAVA_EXTENSION}) is not installed.`);
    }
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    if (!restart && !(await javaServerReady(timeoutMs))) {
        throw new Error('The Java language server is still starting. Try again later, or with restart if it hangs.');
    }
    const api = await inTime(Promise.resolve(extension.activate()), remaining(), 'The Java extension does not start.');
    const before = await importedProjects().catch(() => undefined);
    await waitForChanges([]);

    let subscription: vscode.Disposable | undefined;
    try {
        // The commands return before the import has finished.
        const imported = new Promise<void>(resolve => (subscription = api?.onDidProjectsImport?.(() => resolve())));
        const command = restart
            ? vscode.commands.executeCommand('java.server.restart')
            : vscode.commands.executeCommand('java.execute.workspaceCommand', 'java.project.import');
        await inTime(
            Promise.all([command, imported]),
            remaining(),
            `The Java language server did not finish importing the projects within ${timeoutMs / 1000}s. ` +
                (restart ? 'It may still be importing.' : 'It may still be importing. If it hangs, try again with restart.'),
        );
    } finally {
        subscription?.dispose();
        projectsReloaded();
    }

    // The import skips projects that it already knows, so their changed dependencies have to be reloaded.
    const projects = await importedProjects();
    // If a folder with several projects is deleted, the server only notices the outermost one.
    const deleted = projects.filter(p => !fs.existsSync(p));
    if (deleted.length) {
        const uris = deleted.map(p => vscode.Uri.file(p).toString());
        await vscode.commands.executeCommand('java.execute.workspaceCommand', 'java.project.changeImportedProjects', [], [], uris);
    }
    const buildFiles = projects.map(buildFileIn).filter(f => f !== undefined);
    if (buildFiles.length) {
        await vscode.commands.executeCommand('java.projectConfiguration.update', buildFiles.map(f => vscode.Uri.file(f)));
    }
    projectsReloaded();
    const note = await updateDiagnostics([], remaining());

    const after = await importedProjects();
    const notImported = await foldersNotImported(after);
    return {
        projects: after.map(workspacePath),
        ...(before
            ? {
                  added: after.filter(p => !before.includes(p)).map(workspacePath),
                  removed: before.filter(p => !after.includes(p)).map(workspacePath),
              }
            : {}),
        ...(notImported.length ? { notImported: notImported.map(workspacePath) } : {}),
        ...(note ? { note } : {}),
    };
}

let lastReload: Promise<unknown> = Promise.resolve();

export function registerProjectsTool(server: McpServer): void {
    server.registerTool(
        'reload_java_projects',
        {
            title: 'Reload Java projects',
            description:
                'Makes the Java language server in VS Code import new Maven or Gradle projects and reload the changed build files. ' +
                'Call it after adding, moving or renaming modules, which the server does not notice by itself, and after changing dependencies if they are not picked up. ' +
                'Returns once the projects are built. With restart, it restarts the language server first, which helps if the server hangs or its results are wrong.',
            inputSchema: z.object({
                restart: z
                    .boolean()
                    .default(false)
                    .describe('Restart the language server. Only needed if it hangs, or if reloading did not help. Interrupts whatever else uses it.'),
                timeoutSeconds: z.number().int().min(1).max(1800).default(300).describe('Maximum time to wait for the import and the build.'),
            }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async ({ restart, timeoutSeconds }) => {
            const run = lastReload.then(() => reloadProjects(restart, timeoutSeconds * 1000));
            lastReload = run.catch(() => undefined);
            try {
                const report = await run;
                return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], structuredContent: report as unknown as Record<string, unknown> };
            } catch (err) {
                return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
            }
        },
    );
}

import * as vscode from 'vscode';

/**
 * Test Runner for Java can filter JUnit 5+ tests by tag, but takes the tags only from its
 * `java.test.config` setting. For the duration of a run, the tags are therefore written to the
 * settings of the workspace folder; afterwards the previous values are restored.
 */
const SECTION = 'java.test';
const PENDING_RESTORE_KEY = 'vscodeJavaMcp.pendingTestConfigRestore';
const TEMP_CONFIG_NAME = 'vscode-java-mcp';
/** Value of `java.test.defaultConfig` that selects the built-in configuration instead of `java.test.config`. */
const BUILTIN_CONFIG_NAME = 'default';

type TestConfig = Record<string, unknown>;

export interface TaggedConfig {
    config: TestConfig | TestConfig[];
    /** Set only if `java.test.defaultConfig` must be changed too. */
    defaultConfig?: string;
}

interface SavedFolder {
    folder: string;
    /** Folder-level values before the run. Missing if they were not set. */
    config?: unknown;
    defaultConfig?: unknown;
    /** Content of the settings file before the run. Missing if there was no file. */
    originalText?: string;
    /** Content right after applying the tags, to detect edits made by others during the run. */
    taggedText?: string;
}

/** Applies the tags to every configuration the user has, so the one that would normally be used stays selected. */
export function applyTags(config: unknown, defaultConfig: string | undefined, tags: string[]): TaggedConfig {
    // Tags are ignored unless testKind is 'junit'.
    const withTags = (c: TestConfig): TestConfig => ({ ...c, testKind: 'junit', filters: { ...(c.filters as object | undefined), tags } });
    if (defaultConfig === BUILTIN_CONFIG_NAME) {
        return { config: [withTags({ name: TEMP_CONFIG_NAME, workingDirectory: '${workspaceFolder}' })], defaultConfig: TEMP_CONFIG_NAME };
    }
    if (Array.isArray(config) && config.length) {
        return { config: config.map(withTags) };
    }
    return { config: withTags(config && typeof config === 'object' && !Array.isArray(config) ? (config as TestConfig) : {}) };
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
    return vscode.workspace.fs.readFile(uri).then(
        bytes => Buffer.from(bytes).toString('utf8'),
        () => undefined,
    );
}

function settingsFile(folder: vscode.Uri): vscode.Uri {
    return vscode.Uri.joinPath(folder, '.vscode', 'settings.json');
}

async function restore(saved: SavedFolder[]): Promise<void> {
    for (const s of saved) {
        const uri = vscode.Uri.parse(s.folder);
        const file = settingsFile(uri);
        const untouched = s.taggedText !== undefined && (await readText(file)) === s.taggedText;
        const cfg = vscode.workspace.getConfiguration(SECTION, uri);
        const target = vscode.ConfigurationTarget.WorkspaceFolder;
        await cfg.update('config', s.config, target);
        await cfg.update('defaultConfig', s.defaultConfig, target);

        // The updates above restore the values, but may reformat them or leave an empty file behind.
        if (s.originalText !== undefined) {
            if (untouched) {
                await vscode.workspace.fs.writeFile(file, Buffer.from(s.originalText, 'utf8'));
            }
        } else if (/^\s*\{\s*\}\s*$/.test((await readText(file)) ?? '')) {
            await vscode.workspace.fs.delete(file);
        }
    }
}

let state: vscode.Memento | undefined;

/** Restores settings left behind if VS Code was closed during a filtered run. Call once on activation. */
export async function initTagFilter(workspaceState: vscode.Memento): Promise<void> {
    state = workspaceState;
    const pending = workspaceState.get<SavedFolder[]>(PENDING_RESTORE_KEY);
    if (pending) {
        await restore(pending);
        await workspaceState.update(PENDING_RESTORE_KEY, undefined);
    }
}

/** Runs `fn` while Test Runner for Java is configured to filter by `tags` in the given folders. */
export async function withTagFilter<T>(folders: readonly vscode.WorkspaceFolder[], tags: string[], fn: () => Promise<T>): Promise<T> {
    const saved: SavedFolder[] = [];
    for (const { uri } of folders) {
        const cfg = vscode.workspace.getConfiguration(SECTION, uri);
        saved.push({
            folder: uri.toString(),
            config: cfg.inspect('config')?.workspaceFolderValue,
            defaultConfig: cfg.inspect('defaultConfig')?.workspaceFolderValue,
            originalText: await readText(settingsFile(uri)),
        });
    }
    await state?.update(PENDING_RESTORE_KEY, saved);
    try {
        for (const { uri } of folders) {
            const cfg = vscode.workspace.getConfiguration(SECTION, uri);
            const tagged = applyTags(cfg.get('config'), cfg.get<string>('defaultConfig'), tags);
            await cfg.update('config', tagged.config, vscode.ConfigurationTarget.WorkspaceFolder);
            if (tagged.defaultConfig) {
                await cfg.update('defaultConfig', tagged.defaultConfig, vscode.ConfigurationTarget.WorkspaceFolder);
            }
        }
        for (const s of saved) {
            s.taggedText = await readText(settingsFile(vscode.Uri.parse(s.folder)));
        }
        await state?.update(PENDING_RESTORE_KEY, saved);
        return await fn();
    } finally {
        // If this throws, the pending entry stays and the next activation retries.
        await restore(saved);
        await state?.update(PENDING_RESTORE_KEY, undefined);
    }
}

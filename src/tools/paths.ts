import * as path from 'node:path';
import * as vscode from 'vscode';

/** Resolves a path given by the client: absolute, or relative to the first workspace folder. */
export function resolveFilePath(filePath: string): string {
    return path.isAbsolute(filePath) ? filePath : path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', filePath);
}

import * as path from 'node:path';
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
    files: 'out/test/suite/**/*.test.js',
    extensionDevelopmentPath: ['.', './test/fixtures/other-formatter'].map(p => path.resolve(import.meta.dirname, p)),
    workspaceFolder: './test/fixtures/sample-project',
    launchArgs: ['--disable-extensions'],
    mocha: { ui: 'tdd', timeout: 30000 },
});

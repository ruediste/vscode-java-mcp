# vscode-java-mcp

A VS Code extension that gives [Claude Code](https://claude.com/claude-code) access to VS Code's live Java tooling over a local [MCP](https://modelcontextprotocol.io) server:

| Tool | What it does |
| --- | --- |
| `get_java_diagnostics` | Returns the compiler errors and warnings that the Java language server (JDT LS, from **Extension Pack for Java**) shows in the Problems panel. Faster than a CLI build. Positions are 1-based. |
| `run_java_tests` | Runs tests through VS Code's Test Runner (**Test Runner for Java**) and returns a pass/fail summary with each failing test's file and line. |

The server runs inside the VS Code extension host, listens only on `127.0.0.1`, and handles each request statelessly using the MCP TypeScript SDK v2 (`createMcpHandler`). Both 2025-era and 2026-era MCP clients are supported.

## Requirements

- VS Code 1.100+
- `redhat.java` (Language Support for Java) and `vscjava.vscode-java-test` (Test Runner for Java), for example via the Extension Pack for Java.

## Connecting Claude Code

The server starts automatically when a Java workspace opens. The status bar shows `Java MCP: :<port>`. Click it for the actions.

Pick one way to connect:

- **`.mcp.json` (project scope):** run **Java MCP: Write/Update Workspace .mcp.json**. This adds a `vscode-java` entry and keeps any other servers in the file. Claude Code (CLI or VS Code extension) started in the workspace folder picks it up. The file contains a bearer token, so the extension offers to add it to `.gitignore`.
- **`claude mcp add`:** run **Java MCP: Copy 'claude mcp add' Command** and paste the command into a terminal.

Then check with `claude mcp list`. It should show `vscode-java: ... ✔ Connected`.

The token is stored per workspace in VS Code's SecretStorage. The port is remembered per workspace. So the configuration stays valid across VS Code restarts. If the port must change (for example because it is in use), an existing `.mcp.json` entry is updated automatically.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `vscodeJavaMcp.port` | `0` | Fixed port. `0` reuses the workspace's last port if it is free, otherwise picks a free one. |
| `vscodeJavaMcp.autoStart` | `true` | Start the server when the extension activates. |
| `vscodeJavaMcp.requireAuth` | `true` | Require `Authorization: Bearer <token>` on `/mcp`. |
| `vscodeJavaMcp.autoUpdateMcpJson` | `true` | Keep an existing `vscode-java` entry in `.mcp.json` in sync with the port and token. |

## Security

- The server binds to `127.0.0.1` only.
- Every request must have a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`, which protects against DNS rebinding. Requests with a non-loopback `Origin` are rejected.
- `/mcp` requires a random 256-bit bearer token, compared in constant time.
- `GET /health` returns `{ "status": "ok", "workspace": "<name>" }` without authentication and reveals no secrets.

## How test results are collected

The Test Runner for Java extension has no public API for reading results, and VS Code's `vscode.tests.testResults` is a proposed API. The extension therefore runs tests through VS Code's `testing.run.uri` / `testing.runCurrentFile` commands. Once the run finishes, these commands return its result with each test's state and location.

- **Failure messages:** VS Code leaves the failure messages out of this result. If fresh JUnit XML reports exist (Maven Surefire `TEST-*.xml`, Gradle `test-results/**/*.xml`, configurable through `reportGlob`), their messages and shortened stack traces are added to the matching failures.
- **No results:** if VS Code returns no result, the tool falls back to `testing.runAll` and the JUnit XML reports, and says so in the `note` field.

## Development

```bash
npm install
npm run compile
xvfb-run -a npm test        # integration tests in a downloaded VS Code (drop xvfb-run on macOS/Windows)
npm run package             # builds the .vsix
```

In VS Code:

- Press F5 for **Run Extension** or **Run Extension (sample project)**. Both start `npm: watch` first.
- To run and debug the integration tests from the Testing view, install the recommended *Extension Test Runner*.

### Releasing

`.github/workflows/publish.yml` always publishes the `version` from `package.json`. It runs on a push to the `release` branch or on a pushed tag `v*`:

1. Checks the version:
   - **Push to `release`:** fails if the tag `v<version>` already exists, so you must bump the version first.
   - **Pushed tag:** fails if the tag doesn't match the version.
2. Runs the tests and builds the `.vsix`.
3. Publishes to the VS Code Marketplace and to Open VSX.
4. Creates a GitHub release with the `.vsix` attached. For a branch push, this also creates the tag `v<version>` at the built commit.

Each registry needs a repository secret. If one is missing, that registry is skipped with a warning.

- `VSCE_PAT`: an Azure DevOps personal access token with the *Marketplace → Manage* scope, for the `ruediste` publisher.
- `OVSX_PAT`: an Open VSX access token. The `ruediste` namespace must exist there.

Release from a branch (the workflow creates the tag):

```bash
npm version patch --no-git-tag-version   # bumps package.json and package-lock.json
git commit -am "Release $(node -p "require('./package.json').version")"
git push origin main:release             # or merge main into release
```

Or with a tag:

```bash
npm version patch          # bumps the version, commits and tags
git push --follow-tags
```

### End-to-end check with the real Java tooling

`npm run e2e -- <java-project> <extensions-dir>` starts VS Code on a Java project with the real Java extensions. It verifies that `run_java_tests` reports `passed: 1, failed: 1` and that `get_java_diagnostics` reports an injected compile error.

- `<java-project>` must contain exactly one passing and one failing JUnit test.
- `<extensions-dir>` must contain copies of `redhat.java`, `vscjava.vscode-java-test` and `vscjava.vscode-java-debug`, for example copied from `~/.vscode/extensions`.

## License

MIT

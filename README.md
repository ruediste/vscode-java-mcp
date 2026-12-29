# vscode-java-mcp

A VS Code extension that gives coding agents access to VS Code's live Java tooling over a local [MCP](https://modelcontextprotocol.io) server:

| Tool | What it does |
| --- | --- |
| `get_java_diagnostics` | Returns the compiler errors and warnings that the Java language server (JDT LS, from **Extension Pack for Java**) shows in the Problems panel. Faster than a CLI build. Positions are 1-based. |
| `run_java_tests` | Runs tests through VS Code's Test Runner (**Test Runner for Java**) and returns a pass/fail summary with each failing test's file and line. |

The server runs inside the VS Code extension host, listens only on `127.0.0.1`, and handles each request statelessly using the MCP TypeScript SDK v2. Both 2025-era and 2026-era MCP clients are supported.

## Supported agents

| Agent | Connection |
| --- | --- |
| [Claude Code](https://claude.com/claude-code) (CLI and VS Code extension) | Registered automatically with `claude mcp add` |

Claude Code is currently the only supported agent.

## Requirements

- VS Code 1.100+
- `redhat.java` (Language Support for Java) and `vscjava.vscode-java-test` (Test Runner for Java), for example via the Extension Pack for Java.
- The Claude Code CLI (`claude`) for automatic registration.

## Connecting Claude Code

You don't have to configure anything. When you open a Java project, the extension:

1. Starts the MCP server. The status bar shows `Java MCP: :<port>`.
2. Runs this command in each workspace folder, if the `claude` CLI is installed:

   ```bash
   claude mcp add --scope local --transport http vscode-java http://127.0.0.1:<port>/mcp --header "Authorization: Bearer <token>"
   ```

   It first removes an older `vscode-java` entry. The `local` scope means the server is available only to Claude Code sessions started in that project folder.

Check the connection from the project folder with `claude mcp list`. It should show `vscode-java: ... ✔ Connected`.

The extension looks for the CLI on `PATH` and in the usual install locations (`~/.claude/local`, `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, and `%APPDATA%\npm` on Windows). If yours is elsewhere, set `vscodeJavaMcp.claudePath`.

To register manually, use **Java MCP: Register with Claude Code**. To get the command for a terminal, use **Java MCP: Copy 'claude mcp add' Command**. Both are also in the status bar menu.

The token is stored per workspace in VS Code's SecretStorage, and the port is remembered per workspace. So the registration usually stays valid across restarts, and it is refreshed on every start anyway.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `vscodeJavaMcp.port` | `0` | Fixed port. `0` reuses the workspace's last port if it is free, otherwise picks a free one. |
| `vscodeJavaMcp.autoStart` | `true` | Start the server when the extension activates. |
| `vscodeJavaMcp.requireAuth` | `true` | Require `Authorization: Bearer <token>` on `/mcp`. |
| `vscodeJavaMcp.autoRegisterClaude` | `true` | Run `claude mcp add` when the server starts. |
| `vscodeJavaMcp.claudePath` | `""` | Path to the `claude` CLI. Empty means search automatically. |

## Security

- The server binds to `127.0.0.1` only.
- Every request must have a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`, which protects against DNS rebinding. Requests with a non-loopback `Origin` are rejected.
- `/mcp` requires a random 256-bit bearer token, compared in constant time. Claude Code stores the token in its local configuration (`~/.claude.json`).
- `GET /health` returns `{ "status": "ok", "workspace": "<name>" }` without authentication and reveals no secrets.

## How test results are collected

The Test Runner for Java extension has no public API for reading results, and VS Code's `vscode.tests.testResults` is a proposed API. The extension therefore runs tests through VS Code's `testing.run.uri` / `testing.runCurrentFile` commands. Once the run finishes, these commands return its result with each test's state and location.

- **Failure messages:** VS Code leaves the failure messages out of this result. If fresh JUnit XML reports exist (Maven Surefire `TEST-*.xml`, Gradle `test-results/**/*.xml`, configurable through `reportGlob`), their messages and shortened stack traces are added to the matching failures.
- **No results:** if VS Code returns no result, the tool falls back to `testing.runAll` and the JUnit XML reports, and says so in the `note` field.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing, installing a local build and creating releases.

## License

MIT

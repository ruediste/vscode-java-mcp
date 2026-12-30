# Java MCP Bridge for AI agents

![An agent finds a bug with a breakpoint and fixes it in the running program](docs/demo.webp)

A VS Code extension that gives AI coding agents access to VS Code's live Java tooling over a local [MCP](https://modelcontextprotocol.io) server:

| Tool | What it does |
| --- | --- |
| `get_java_diagnostics` | Returns the compiler errors and warnings that the Java language server (JDT LS, from **Extension Pack for Java**) shows in the Problems panel, [including changes made a moment ago](#diagnostics-after-a-change). Faster than a CLI build. Positions are 1-based. |
| `run_java_tests` | Runs tests through VS Code's Test Runner (**Test Runner for Java**) and returns a pass/fail summary with each failing test's file and line. Can be limited to a file or folder, to [several files](#running-several-files), to [single test methods](#running-single-tests) and to [JUnit tags](#filtering-tests-by-tag). |
| `reload_java_projects` | [Imports new modules](#changing-the-project-structure) and reloads changed build files. Can also restart the Java language server. |
| `format_java_files` | [Formats Java files](#formatting) with the Java extension and your formatter settings, and saves them. Can also organize the imports. |
| `rename_java_symbol` | [Renames](#refactoring) a class, method, field, parameter or local variable everywhere in the workspace, including overriding methods and the file of a class. |
| `move_java_files` | [Moves classes](#refactoring) to another package and updates the imports and qualified names. |
| `find_java_references` | Finds the usages of a symbol, each with the method that contains it, or its implementations and overriding methods. |
| `list_java_code_actions`, `apply_java_code_action` | [Quick fixes and code generators](#quick-fixes-and-generated-code) of the Java extension: add an import, implement missing methods, generate getters and constructors, and more. |
| `delete_java_symbol` | [Deletes classes, methods or fields](#deleting-unused-code), but only if nothing uses them. |
| `search_java_types` | Finds classes by a [part of their name](#looking-up-classes), in the workspace, its dependencies and the JDK. |
| `get_java_source` | Returns the [API or source](#looking-up-classes) of a class in the workspace, its dependencies or the JDK. |
| `start_java_debugging`, `continue_java_debugging`, `get_java_debug_state`, `set_java_breakpoints`, `stop_java_debugging` | [Debug](#debugging) tests, launch configurations, main classes and running programs, with breakpoints, stepping, variables and expressions. |

The server runs inside the VS Code extension host, listens only on `127.0.0.1`, and handles each request statelessly using the MCP TypeScript SDK v2. Both 2025-era and 2026-era MCP clients are supported.

## Supported agents

| Agent | Connection |
| --- | --- |
| [Claude Code](https://claude.com/claude-code) (CLI and VS Code extension) | Automatic, see [Connecting Claude Code](#connecting-claude-code) |
| GitHub Copilot in VS Code, and other agents that use the MCP servers of VS Code | Automatic, see [Connecting GitHub Copilot in VS Code](#connecting-github-copilot-in-vs-code) |
| GitHub Copilot CLI, OpenAI Codex, Gemini CLI, opencode | Copy the configuration, see [Connecting other agents](#connecting-other-agents) |
| Any other agent that supports MCP servers over HTTP | Copy the generic configuration, or let the agent configure itself |

## Requirements

- VS Code 1.101+
- `redhat.java` (Language Support for Java) and `vscjava.vscode-java-test` (Test Runner for Java), and `vscjava.vscode-java-debug` (Debugger for Java) for the debugging tools, for example via the Extension Pack for Java.
- The Claude Code CLI (`claude`), only for the automatic registration with Claude Code.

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

## Connecting GitHub Copilot in VS Code

You don't have to configure anything. The extension offers the server to VS Code, which lists it as `vscode-java` under **MCP: List Servers**. The tools are available in agent mode. To turn this off, disable `vscodeJavaMcp.autoRegisterCopilot`.

## Connecting other agents

Run **Java MCP: Connect an AI Agent...** (also in the status bar menu) and pick your agent. This copies its configuration, including the access token, to the clipboard. If the agent has a configuration file in the project, you can open it from the notification. Then paste, save and restart the agent.

| Agent | File in the project |
| --- | --- |
| GitHub Copilot CLI | `.mcp.json` |
| OpenAI Codex | `.codex/config.toml` (only read in trusted projects) |
| Gemini CLI | `.gemini/settings.json` |
| opencode | `opencode.json` |

If the file already has content, merge the `vscode-java` entry into it.

For any other agent, there are two choices:

- **JSON configuration** copies an `mcpServers` entry, the format most agents use. Some agents name the fields differently, so check their documentation.
- **Let the agent do it** copies a prompt. Paste it into the chat, and the agent adds the server to its own configuration. The prompt contains the access token, so the agent's model provider sees it. The token only works on your computer.

Keep in mind:

- **Don't commit the token.** Add the configuration file to `.gitignore`, or keep the entry out of your commits.
- **Every project has its own port and token**, so use the configuration of the project and not the global one of the agent.
- **The configuration is not updated automatically.** The port only changes if it is taken when VS Code starts. To rule that out, set a fixed `vscodeJavaMcp.port` in the settings of the workspace.
- **VS Code must be running** with the project open.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `vscodeJavaMcp.port` | `0` | Fixed port. `0` reuses the workspace's last port if it is free, otherwise picks a free one. |
| `vscodeJavaMcp.autoStart` | `true` | Start the server when the extension activates. |
| `vscodeJavaMcp.requireAuth` | `true` | Require `Authorization: Bearer <token>` on `/mcp`. |
| `vscodeJavaMcp.autoRegisterClaude` | `true` | Run `claude mcp add` when the server starts. |
| `vscodeJavaMcp.autoRegisterCopilot` | `true` | Offer the server to GitHub Copilot and other agents that use the MCP servers of this VS Code window. |
| `vscodeJavaMcp.claudePath` | `""` | Path to the `claude` CLI. Empty means search automatically. |

## Security

- The server binds to `127.0.0.1` only.
- Every request must have a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`, which protects against DNS rebinding. Requests with a non-loopback `Origin` are rejected.
- `/mcp` requires a random 256-bit bearer token, compared in constant time. Claude Code stores the token in its local configuration (`~/.claude.json`). For agents you connect yourself, it is in the file you pasted it into.
- Agents that are connected can run code of your project: tests, programs, and expressions in the debugger. Your agent asks for permission before it calls a tool, unless you have allowed it.
- `GET /health` returns `{ "status": "ok", "workspace": "<name>" }` without authentication and reveals no secrets.

## Diagnostics after a change

An agent often asks for the errors right after writing a file, before VS Code has noticed the change. `get_java_diagnostics` therefore waits until the change has arrived, compiles the workspace incrementally and waits for the resulting diagnostics. This typically takes about 2 seconds, or less than a second if nothing has changed.

Agents should pass the files they have edited in `changedFiles`. The tool then waits for exactly these files instead of a fixed time. It doesn't limit the result: errors that the change causes in other files are returned too. Use `filePath` to get the diagnostics of a single file.

On Linux, VS Code misses changes in nested folders that are created at once, as for a new package. The extension watches such folders itself, and tells VS Code and the Java language server about the changes.

If the result may be incomplete, the `note` field says so. This is the case if:

- the build takes longer than `timeoutSeconds` (default 60).
- the Java language server has started or reloaded its projects less than half a minute ago.
- a changed file is not in the workspace that is open in VS Code, for example in another Git worktree. Such files are not compiled.
- VS Code doesn't report changes of a file, for example because of `files.watcherExclude`.
- a file belongs to a Maven or Gradle project that the Java language server has not imported. The agent is told to call `reload_java_projects`.

## Changing the project structure

The Java language server doesn't notice new modules while it is running, for example after a Maven project was split into several modules. Their files are then not compiled, and show no errors. The command **Java: Reload Projects** doesn't help either.

`reload_java_projects` imports the new modules, reloads the build files of the others, and builds. It returns the imported projects, which ones are new or gone, and the folders with a build file that could not be imported. With `restart`, it restarts the language server first, for the case that it hangs or keeps returning wrong results.

To do the same by hand, run **Java: Import Java Projects into Workspace** or **Java: Restart Java Language Server** from the command palette.

## Running several files

Pass the test files in `filePaths`, for example `{"filePaths": ["src/test/java/com/example/CalculatorTest.java", "src/test/java/com/example/ParserTest.java"]}`. This is faster than one call per file, because the tests of a project run in the same JVM (one for each test framework).

- The result includes the failure messages and stack traces.
- `testNames` runs the methods with these names in all of the files. `tags` works as usual.
- `timeoutSeconds` applies to the whole call. When it expires, the results so far are not available.
- Disabled tests, and those excluded by `tags`, are counted as `notRun`.
- If a file doesn't exist or contains no tests, nothing runs and the `note` names the file.

This uses the `runTests` tool built into VS Code. In versions that don't have it, the files run one after another, each in its own JVM, and without failure messages.

## Running single tests

Pass `testNames` together with the `.java` file in `filePath`, for example `{"filePath": "src/test/java/com/example/CalculatorTest.java", "testNames": ["addsNumbers"]}`. Names must match the method name exactly; all overloads and all methods with that name in nested classes run.

As with `filePaths`, the result includes the failure messages and stack traces. This uses the `runTests` tool built into VS Code. In versions that don't have it, the call returns an explanation instead.

## Filtering tests by tag

`run_java_tests` accepts a `tags` list, for example `["fast", "!db"]`. It runs the tests that have at least one of the listed `@Tag`s and none of those prefixed with `!`. It can be combined with `scope`, `filePath` and `filePaths`.

- Tags work for JUnit 5 and later. Test Runner for Java ignores them for JUnit 4 and TestNG, so those tests still run.
- Test Runner for Java only reads tags from its `java.test.config` setting. The extension therefore changes `.vscode/settings.json` for the duration of the run and restores it afterwards (on the next start, if VS Code was closed during the run). `filters.tags` in your own configuration is replaced for that run.
- While a filtered run is in progress, other `run_java_tests` calls are refused. Tests you start yourself in VS Code during that time are filtered too.

## Refactoring

Agents usually rename with search and replace, which needs many steps and confuses overloads and unrelated symbols with the same name. `rename_java_symbol` and `move_java_files` use the Java language server instead and need one call.

Symbols are addressed by name: `com.acme.Foo`, `Foo.Inner`, `Foo#field` or `Foo#method(String, int)`. The package and the parameter types are only needed if the name is not unique. For local variables and parameters, the agent passes the file and line.

Both tools, as well as `apply_java_code_action`:

- compile afterwards, and return the changed files and the compile errors that are **new**, including those in other files.
- change nothing if a file has unsaved changes in VS Code, if a file outside of the workspace would change, or if the new name is taken.
- write the files directly. Your save actions, such as formatting, don't run, so the changes stay small. Use your version control to review or undo them.

Not changed are strings, comments that don't link to the symbol, and other files such as XML configuration.

Changing a method signature and extracting methods are not available, because the Java extension only offers them through dialogs.

## Deleting unused code

`delete_java_symbol` deletes classes, methods and fields together with their documentation, and a file if nothing is left in it. It refuses and returns the reason if:

- something uses the code. Code that is only used by other unused code can be deleted together with it in one call.
- a method overrides another one or is overridden.
- it has annotations through which a framework can use it, such as `@Test`, `@Bean` or `@Entity`. The agent can override this with `allowAnnotated`.
- it has a `main` method, or the name of a class is in a configuration file, such as XML, properties, YAML or `META-INF/services`.

It compiles afterwards and undoes the deletion if there are new errors. Usages by reflection and by code outside of the workspace are not found, so be careful with libraries.

## Debugging

The debugging tools let an agent look at what really happens instead of guessing or adding print statements. They are made for few calls: `start_java_debugging` sets the breakpoints, starts the program, waits until it stops, and returns the stack, the local variables, the values of expressions and the output at once.

| To debug | Pass |
| --- | --- |
| a test | `filePath`, and `testName` for a single method |
| a launch configuration or compound of `launch.json` | `launchConfig` |
| a program | `mainClass`, optionally with `args`, `vmArgs` and `env` |
| a running JVM, started with `-agentlib:jdwp=...` | `attach` with the `port` |

- **Failing tests:** without breakpoints, a debugged test stops where the exception is thrown. So `{"filePath": ".../OrderTest.java", "testName": "addsTax", "endSession": true}` shows the variables at the failure in one call. By default, it stops at every `RuntimeException` and `Error`.
- **Test results:** when a debugged test has ended, `testResult` says whether it passed. If it failed and the debugger did not stop at the cause, for example a checked exception, the failed test is run again without the debugger to return the message and the stack trace.
- **Breakpoints** are set on a line or on a method (`Foo#bar`), and can have a condition, a hit count, or a message to print instead of stopping. `stopOnExceptions` stops at exceptions by class name. Exceptions that are thrown and handled inside of libraries are skipped. A condition can't be combined with a hit count or a message.
- **Stepping:** `continue_java_debugging` continues, steps, runs to a line or pauses. With `count`, it repeats that and returns the expressions for each stop, for example for all iterations of a loop. Stepping into a method skips the classes of the JDK.
- **Threads:** only the threads that reach a breakpoint stop, the others keep running. Steps stay in their thread, and `continue` shows threads that are already stopped one after the other.
- **Changing the code:** when `continue_java_debugging` gets `changedFiles`, it compiles them and replaces the classes in the running program first. A changed method that is being executed starts again. `restartFrame` goes back to the start of any method on the stack, so an agent can fix the code and repeat a failing test in the same session. Side effects of the first run stay. Java can only replace the bodies of methods: new or removed methods, fields and lambdas need a new start.
- **Variables** are shown with one level of fields by default. `depth` shows more. `get_java_debug_state` returns the variables of other stack frames and evaluates more expressions. An expression that never ends is given up after 15 seconds, and its thread stays blocked until the session ends.

The sessions are normal VS Code sessions. You see where the program is stopped and can step yourself, and the agent can also inspect a session that you have started. An agent doesn't start a new session while you are debugging, unless it asks for that explicitly.

Things to know:

- Evaluated expressions are executed in the program, with all side effects.
- The agent's breakpoints appear in VS Code. They are removed when its sessions end. Yours are never removed, and the program stops at them too.
- During a session of the agent, the classes of exceptions to stop at replace the ones in `java.debug.settings.exceptionBreakpoint`.
- If there are compile errors in the workspace, `java.debug.settings.onBuildFailureProceed` is turned on in your user settings until the program has started. Otherwise VS Code would ask you whether to continue. `run_java_tests` does the same during the run.
- The output is returned if the program uses the internal console. That is the default here, unless your launch configuration says otherwise. For compounds, set `"console": "internalConsole"` in their configurations.
- The JVM can only replace the code inside of methods. After adding, removing or changing the signature of methods, fields or classes, the program has to be started again. The tool says so.

## Quick fixes and generated code

`list_java_code_actions` returns what the light bulb in VS Code offers for a line, for example `Import 'BigDecimal' (java.math)`, `Add unimplemented methods` or `Generate Getter for 'size'`. `apply_java_code_action` applies one of them by its title. Actions that would open a dialog are left out.

To add all missing imports and remove the unused ones, `format_java_files` has the option `organizeImports`. Classes whose name exists in several packages are not imported.

## Looking up classes

`get_java_source` prevents agents from guessing the API of a library or unpacking JAR files. `java.util.List` returns an outline with all accessible members, and `java.util.List#of` the source of a member with its documentation. The result matches the versions that your project uses. Classes without attached sources are decompiled.

If the agent doesn't know the exact name, `search_java_types` finds classes by a part of it (`Repository`), an abbreviation (`CHM` for `ConcurrentHashMap`) or a pattern, optionally in a package (`com.acme.*Service`). The classes of the workspace come first.

## Formatting

Changes that an agent writes to disk bypass VS Code's format on save. `format_java_files` formats the given files with the Java extension and saves them, so your save actions (such as organizing imports) run as well. Files are left alone if they have unsaved changes in VS Code.

If other extensions can format Java files as well, such as clang-format, set `editor.defaultFormatter` to `redhat.java` for Java and enable `editor.formatOnSave`. VS Code does not let extensions choose the formatter, so without format on save, any of them could be used.

If organizing imports on save finds a class name in several packages, the Java extension asks which one to import. The tool closes this question, as nobody may be there to answer it, and leaves the import out. The result tells the agent to add it.

The agent is told about the tool and decides when to call it. To have files formatted every time, add an instruction to your project's `CLAUDE.md` or `AGENTS.md`, for example: "After editing Java files, run `format_java_files` on them."

## Cancelling a test run

A run started by `run_java_tests` is cancelled when:

- `timeoutSeconds` (default 120) expires. The call then returns `status: "timeout"` with the results so far, except for runs with `filePaths` or `testNames`.
- The agent cancels the call, for example when you interrupt it, or the connection drops.

Runs with `filePaths` or `testNames` are cancelled on their own. For other runs, VS Code offers no way to cancel a single one, so this cancels **all** test runs in that VS Code window, including those you started yourself.

## How test results are collected

The Test Runner for Java extension has no public API for reading results, and VS Code's `vscode.tests.testResults` is a proposed API. The extension therefore runs tests through VS Code's `testing.run.uri` / `testing.runCurrentFile` commands. Once the run finishes, these commands return its result with each test's state and location.

- **New files:** Test Runner for Java misses test classes that were created on disk while VS Code is running. If files changed since the last run contain tests that VS Code doesn't know, the extension refreshes the tests first.
- **Failure messages:** VS Code leaves the failure messages out of this result, except when running [several files](#running-several-files) or [single tests](#running-single-tests). If fresh JUnit XML reports exist (Maven Surefire `TEST-*.xml`, Gradle `test-results/**/*.xml`, configurable through `reportGlob`), their messages and shortened stack traces are added to the matching failures.
- **No results:** if VS Code returns no result, the tool falls back to `testing.runAll` and the JUnit XML reports, and says so in the `note` field.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building, testing, installing a local build and creating releases.

## License

MIT

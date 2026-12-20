import ael
import ael.impl
import ael.ref

# System-wide requirements

ael.Requirement("companion_workspace") {
    title = "Companion terminal workspace"
    statement = "bypane hosts interactive tabs beside a coding agent chat and pushes structured human feedback back to the caller pane."
    description = "Supports Markdown, files, unified diffs, PNG images, tables, charts, streaming logs, ask gates, declarative UIs, custom apps, and live activity."
}

ael.Requirement("stateless_cli_and_mcp") {
    title = "Stateless CLI and MCP clients"
    statement = "CLI commands and stdio MCP tools operate on the live session workspace without maintaining a second state store."
    description = "Clients send newline-delimited JSON requests over a per-session local Unix socket owned by the running TUI process."
}

ael.Requirement("human_only_approval_gates") {
    title = "Human-only approval gates"
    statement = "Automation through the agent driver cannot self-submit ask prompts, protected UI actions, notes, dialogs, or pending app gates."
    description = "Defaults may be highlighted for convenience, while activation requires a human key or click event or trusted custom-app code."
}

ael.Requirement("declarative_generative_ui") {
    title = "Declarative generative UI"
    statement = "Agents render interactive forms, controls, charts, and reactive state bindings from JSON specs without executing arbitrary code."
    description = "Powered by @json-render/tui built-in widgets plus bypane Slider, Toggle, Segmented, and Timeline controls with live patch updates."
}

ael.Requirement("custom_tui_apps") {
    title = "Isolated custom tui-sdk apps"
    statement = "Agents launch custom TypeScript or JavaScript tui-sdk applications inside a forked child worker speaking a minimal frame protocol."
    description = "Process separation isolates crashes, stdout capture, and rendering state from the host TUI while running with the user's OS privileges."
}

ael.Requirement("hybrid_activity_rail") {
    title = "Hybrid activity rail"
    statement = "Session activity folds raw tool calls into phases, diff summaries, and inspectable steps from zero-token hooks or MCP/CLI calls."
    description = "Events append to a per-session disk spool before optional live delivery or auto-docking so capture works before a pane exists."
}

ael.Requirement("multi_terminal_integration") {
    title = "Multi-terminal docking and feedback"
    statement = "bypane detects session identity and caller origin across phux, Herdr, Rex, tmux, and Ghostty to dock and paste feedback."
    description = "Each host adapter uses its native CLI or automation bridge, falling back to clipboard copy when origin paste is unavailable."
}

# System-wide constraints

ael.Constraint("node24_esm_runtime") {
    title = "Node.js 24+ ES module runtime"
    category = "platform"
    statement = "Shipped TypeScript and compiled CLI execute as ES modules on Node.js 24 or newer."
    description = "Declared in package.json engines (>=24.0.0) and type: module; tests run directly via node --test test/*.test.ts."
    scope = [ref.component("cli"), ref.component("workspace"), ref.component("ipc"), ref.component("mcp")]
}

ael.Constraint("local_only_no_backend") {
    title = "Local-only workspace execution"
    category = "security"
    statement = "Workspace state, activity spools, and IPC remain local to the host with no hosted backend or database service."
    description = "Only optional npm registry version checks leave the host; workspace IPC relies on per-user Unix socket filesystem permissions."
    scope = [ref.component("ipc"), ref.component("workspace"), ref.component("activity"), ref.component("mcp")]
}

# Cross-cutting architectural decisions

ael.Decision("single_workspace_over_unix_socket") {
    title = "Single workspace over Unix socket"
    statement = "CLI and MCP processes forward every operation over a local Unix socket to one live TUI WorkspaceStore."
    rationale = "Keeping one authoritative in-memory store prevents split-brain tabs, duplicate waiters, and conflicting feedback state across concurrent CLI and MCP callers."
    motivated_by = [ref.requirement("stateless_cli_and_mcp"), ref.constraint("local_only_no_backend")]
    governs = [
        ref.component("ipc"),
        ref.component("mcp"),
        ref.component("cli"),
        ref.component("workspace"),
    ]
    rejected_alternatives = {
        in_process_mcp_store = "Maintaining workspace state inside the stdio MCP process would split state from CLI commands and terminal interactions."
    }
}

ael.Decision("pure_leaf_foundations") {
    title = "Keep leaf foundations dependency-free"
    statement = "config, app_protocol, codecs, and contracts avoid upward imports into transport, UI, CLI, MCP, or workspace runtime modules."
    rationale = "Keeping low-level configuration, codecs, and wire schemas acyclic lets clients, workers, and tests reuse them without pulling the TUI shell."
    assumes = [ref.assumption("contracts_type_only_activity_import")]
    governs = [
        ref.component("config"),
        ref.component("app_protocol"),
        ref.component("codecs"),
        ref.component("contracts"),
    ]
}

ael.Decision("isolated_app_worker_protocol") {
    title = "Run custom apps in child workers"
    statement = "Custom tui-sdk app modules execute inside a forked child process that communicates with the host only through app_protocol."
    rationale = "Isolating arbitrary app code keeps app errors, timers, and module resolution out of the host TUI loop while blitting serialized frames into host tabs."
    motivated_by = [ref.requirement("custom_tui_apps")]
    assumes = [ref.assumption("app_worker_not_os_sandbox")]
    governs = [
        ref.component("app_protocol"),
        ref.component("app_host"),
        ref.component("app_worker"),
    ]
}

ael.Decision("json_render_tui_engine") {
    title = "Use @json-render/tui for declarative UIs"
    statement = "Declarative ui surfaces render standard @json-render/tui specs with four custom bypane controls instead of a bespoke declarative engine."
    rationale = "Replaced the custom declarative UI engine in CEC-269 (commit 46c51b3) to reuse standard spec/patch semantics, bindings, and widgets while preserving human-only guards."
    motivated_by = [ref.requirement("declarative_generative_ui")]
    governs = [ref.component("declarative_ui"), ref.component("shell")]
}

ael.Decision("human_only_agent_gates") {
    title = "Enforce human-only gates in shell and UI"
    statement = "Automation steps through tui/agent are filtered by allowAgentStep and protected UI actions are stripped from watchers and remote sync."
    rationale = "Agents should be able to navigate, inspect, and pre-highlight defaults without silently approving human gates, notes, or modal confirmations."
    motivated_by = [ref.requirement("human_only_approval_gates")]
    governs = [ref.component("shell"), ref.component("declarative_ui")]
}

# Components (15 components owning all 25 src/*.ts files)

ael.Component("config") {
    title = "User configuration"
    runtime = "in_process_ts_module"
    statement = "Loads and persists user-level bypane configuration such as auto-dock, activity auto-open, split direction, and update check settings."
    forbids = [
        ael.Forbid(ref.component("contracts")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("codecs")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("multiplexer")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("activity")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_protocol")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("onboarding")) {per = [ref.decision("pure_leaf_foundations")]},
    ]
}

ael.Component("app_protocol") {
    title = "Custom app worker protocol"
    runtime = "in_process_ts_types"
    statement = "Defines the parent-to-worker and worker-to-parent message types, serialized frames, and custom app context interface."
    forbids = [
        ael.Forbid(ref.component("config")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("contracts")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("codecs")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("multiplexer")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("activity")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("onboarding")) {per = [ref.decision("isolated_app_worker_protocol")]},
    ]
}

ael.Component("contracts") {
    title = "Shared surface and IPC contracts"
    runtime = "in_process_ts_types"
    statement = "Declares the discriminated unions for surfaces, presentation inputs, origins, IPC messages, and waiter outcomes."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Type-only import of ActivityEvent and ActivityViewMode for ActivitySurface and PresentActivityInput."},
    ]
    forbids = [
        ael.Forbid(ref.component("config")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("codecs")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("multiplexer")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_protocol")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("onboarding")) {per = [ref.decision("pure_leaf_foundations")]},
    ]
}

ael.Component("codecs") {
    title = "Content codecs and diff parsers"
    runtime = "in_process_ts_module"
    statement = "Provides pure TypeScript PNG decoding and unified diff parsing plus Git diff invocation without touching workspace or UI state."
    uses = [
        ael.Use(ref.component("contracts")) {purpose = "Uses DiffLine and DiffSurface type contracts."},
    ]
    forbids = [
        ael.Forbid(ref.component("config")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("multiplexer")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("activity")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_protocol")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("pure_leaf_foundations")]},
        ael.Forbid(ref.component("onboarding")) {per = [ref.decision("pure_leaf_foundations")]},
    ]
}

ael.Component("multiplexer") {
    title = "Terminal multiplexer adapters"
    runtime = "in_process_ts_module"
    statement = "Detects session identity and caller origin, splits companion panes, and delivers untrusted feedback across supported terminal hosts."
    uses = [
        ael.Use(ref.component("config")) {purpose = "Reads split direction and multiplexer preferences."},
        ael.Use(ref.component("contracts")) {purpose = "Uses SurfaceOrigin type contract."},
    ]
    forbids = [
        ael.Forbid(ref.component("ipc")) {reason = "Host adapters stay below socket framing so ipc can invoke auto-dock without circular transport control."},
        ael.Forbid(ref.component("workspace")) {reason = "Terminal adapters route strings and pane IDs without owning workspace state."},
        ael.Forbid(ref.component("shell")) {reason = "Host adapters must not depend on the TUI shell."},
        ael.Forbid(ref.component("cli")) {reason = "Host adapters must not import the CLI entrypoint."},
        ael.Forbid(ref.component("mcp")) {reason = "Host adapters must not depend on MCP JSON-RPC handling."},
        ael.Forbid(ref.component("declarative_ui")) {reason = "Host adapters have no dependency on @json-render/tui surfaces."},
        ael.Forbid(ref.component("app_host")) {reason = "Host adapters do not manage custom app child workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "Host adapters must not import worker runtime code."},
        ael.Forbid(ref.component("onboarding")) {reason = "Host adapters stay independent of setup, hooks, and updater flows."},
        ael.Forbid(ref.component("activity")) {reason = "Host adapters do not read or write the activity spool."},
        ael.Forbid(ref.component("codecs")) {reason = "Host adapters do not parse diffs or PNG buffers."},
        ael.Forbid(ref.component("app_protocol")) {reason = "Host adapters do not speak the custom app worker protocol."},
    ]
    satisfies = [ref.requirement("multi_terminal_integration")]
}

ael.Component("ipc") {
    title = "Local Unix socket IPC"
    runtime = "in_process_ts_module"
    statement = "Frames newline-delimited JSON over per-user Unix sockets with path-length fallback, auto-dock lockfile coordination, and abort propagation."
    uses = [
        ael.Use(ref.component("config")) {purpose = "Checks user autoDock configuration before splitting a pane."},
        ael.Use(ref.component("contracts")) {purpose = "Uses IpcRequest and IpcResponse wire contracts."},
        ael.Use(ref.component("multiplexer")) {purpose = "Invokes canAutoDock and autoDockPane on missing or refused sockets."},
    ]
    forbids = [
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("declarative_ui")) {reason = "Socket framing must not depend on UI rendering."},
        ael.Forbid(ref.component("app_host")) {reason = "Socket framing does not manage custom app workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "Socket framing must not import worker runtime code."},
        ael.Forbid(ref.component("onboarding")) {reason = "Socket transport stays independent of setup and hook installation."},
        ael.Forbid(ref.component("activity")) {reason = "Socket framing stays generic rather than encoding activity spool rules."},
        ael.Forbid(ref.component("codecs")) {reason = "Socket framing does not decode surface media."},
        ael.Forbid(ref.component("app_protocol")) {reason = "Host-worker app IPC is separate from client-workspace Unix sockets."},
    ]
    satisfies = [ref.requirement("stateless_cli_and_mcp")]
}

ael.Component("activity") {
    title = "Activity spool and rail"
    runtime = "in_process_ts_module"
    statement = "Persists per-session activity events to a bounded JSONL disk spool, folds them into phases, and renders the interactive activity rail."
    uses = [
        ael.Use(ref.component("ipc")) {purpose = "Uses socketDir to locate the per-user temporary directory for session spools."},
        ael.Use(ref.component("contracts")) {purpose = "Uses ActivitySurface type contract."},
        ael.Use(ref.component("workspace")) {purpose = "Type-only import of WorkspaceStore for activity-surface actions."},
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) {reason = "Activity modules must not invoke the CLI entrypoint."},
        ael.Forbid(ref.component("mcp")) {reason = "Activity modules must not depend on the MCP gateway."},
        ael.Forbid(ref.component("multiplexer")) {reason = "Activity capture and rail do not directly drive terminal multiplexers."},
        ael.Forbid(ref.component("shell")) {reason = "Activity rail is composed by the shell without importing shell internals."},
        ael.Forbid(ref.component("declarative_ui")) {reason = "Activity rail renders directly on tui frames without @json-render/tui."},
        ael.Forbid(ref.component("app_host")) {reason = "Activity rail does not host custom app workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "Activity rail must not import worker code."},
        ael.Forbid(ref.component("onboarding")) {reason = "Activity spooling stays independent of setup and updater code."},
        ael.Forbid(ref.component("codecs")) {reason = "Activity folding does not parse PNGs or unified diffs."},
        ael.Forbid(ref.component("config")) {reason = "Activity spool does not directly load user config."},
        ael.Forbid(ref.component("app_protocol")) {reason = "Activity rail does not speak the custom app protocol."},
    ]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Component("workspace") {
    title = "Workspace store and demo loader"
    runtime = "in_process_ts_module"
    statement = "Owns ordered session tabs, focus, notes, checklists, blocking waiter lifecycles, compact receipts, serialization, and demo fixtures."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Aggregates activity events, describes selections, and generates demo activity events."},
        ael.Use(ref.component("codecs")) {purpose = "Decodes PNG images and parses or computes Git unified diffs."},
        ael.Use(ref.component("contracts")) {purpose = "Uses Surface, PresentInput, and waiter outcome type contracts."},
        ael.Use(ref.component("declarative_ui")) {purpose = "Imports EMPTY_UI_SPEC default for declarative UI surfaces."},
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("multiplexer")) {reason = "Workspace state must stay independent of terminal-host CLIs and paste paths."},
        ael.Forbid(ref.component("shell")) {reason = "WorkspaceStore stays independent of TUI layout and keyboard routing."},
        ael.Forbid(ref.component("onboarding")) {reason = "WorkspaceStore must not depend on setup, hooks, skills, or updater code."},
        ael.Forbid(ref.component("app_host")) {reason = "WorkspaceStore tracks app metadata and waiters without spawning child workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "WorkspaceStore must not import custom app worker code."},
        ael.Forbid(ref.component("app_protocol")) {reason = "WorkspaceStore does not serialize host-worker frame messages."},
    ]
    satisfies = [ref.requirement("companion_workspace")]
}

ael.Component("declarative_ui") {
    title = "Declarative @json-render/tui engine"
    runtime = "in_process_ts_module"
    statement = "Renders @json-render/tui specs with custom Slider, Toggle, Segmented, and Timeline controls while enforcing human-only action guards."
    uses = [
        ael.Use(ref.component("contracts")) {purpose = "Uses UiSurface type contract."},
        ael.Use(ref.component("workspace")) {purpose = "Type-only import of WorkspaceStore for UI session updates."},
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) {reason = "Declarative UI engine stays reusable outside the CLI entrypoint."},
        ael.Forbid(ref.component("mcp")) {reason = "Declarative UI engine must not depend on MCP JSON-RPC."},
        ael.Forbid(ref.component("ipc")) {reason = "Declarative UI engine does not open Unix sockets."},
        ael.Forbid(ref.component("multiplexer")) {reason = "Declarative UI engine does not drive terminal multiplexers."},
        ael.Forbid(ref.component("onboarding")) {reason = "Declarative UI engine does not run setup or updater code."},
        ael.Forbid(ref.component("app_host")) {reason = "Declarative UIs run in-process without child workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "Declarative UIs must not import custom app worker code."},
        ael.Forbid(ref.component("shell")) {reason = "Declarative UI surface plugs into shell without circular shell imports."},
        ael.Forbid(ref.component("activity")) {reason = "Declarative UI engine is unrelated to the activity spool."},
        ael.Forbid(ref.component("codecs")) {reason = "Declarative UI engine does not parse diffs or PNGs."},
        ael.Forbid(ref.component("app_protocol")) {reason = "Declarative UIs do not use the custom app worker protocol."},
    ]
    satisfies = [ref.requirement("declarative_generative_ui")]
}

ael.Component("app_host") {
    title = "Custom app worker host"
    runtime = "in_process_ts_module"
    statement = "Forks child worker processes for custom tui-sdk apps, blits serialized frames into host tabs, and relays input and submission events."
    uses = [
        ael.Use(ref.component("app_protocol")) {purpose = "Speaks HostToWorkerMsg, SerializedFrame, and WorkerToHostMsg."},
        ael.Use(ref.component("ipc")) {purpose = "Uses socketDir for temporary inline app modules."},
        ael.Use(ref.component("workspace")) {purpose = "Type-only import of WorkspaceStore for app submission and state updates."},
        ael.Use(ref.component("contracts")) {purpose = "Uses AppSurface type contract."},
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) {reason = "App host must not import the CLI entrypoint."},
        ael.Forbid(ref.component("mcp")) {reason = "App host must not depend on MCP JSON-RPC."},
        ael.Forbid(ref.component("multiplexer")) {reason = "App host does not split panes or paste to terminal origins."},
        ael.Forbid(ref.component("shell")) {reason = "App host is composed by the shell without importing shell internals."},
        ael.Forbid(ref.component("declarative_ui")) {reason = "Custom apps are separate from @json-render/tui sessions."},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("onboarding")) {reason = "App host does not install hooks, skills, or updates."},
        ael.Forbid(ref.component("activity")) {reason = "App host does not touch the activity spool."},
        ael.Forbid(ref.component("codecs")) {reason = "App host does not decode PNGs or parse unified diffs."},
        ael.Forbid(ref.component("config")) {reason = "App host does not read user-level config."},
    ]
    satisfies = [ref.requirement("custom_tui_apps")]
}

ael.Component("app_worker") {
    title = "Custom app child worker"
    runtime = "child_node_process"
    statement = "Boots an isolated Node child process that imports a custom tui-sdk module, renders frames, and sends events over app_protocol."
    uses = [
        ael.Use(ref.component("app_protocol")) {purpose = "Exchanges HostToWorkerMsg and WorkerToHostMsg with the parent host."},
    ]
    forbids = [
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("ipc")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("multiplexer")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("mcp")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("config")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("onboarding")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("activity")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("codecs")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("contracts")) {per = [ref.decision("isolated_app_worker_protocol")]},
    ]
    satisfies = [ref.requirement("custom_tui_apps")]
}

ael.Component("shell") {
    title = "Interactive TUI shell"
    runtime = "in_process_ts_module"
    statement = "Draws workspace tabs, surface bodies, overlays, and text selection while routing keys, feedback actions, and allowAgentStep policies."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Renders the activity rail and aggregates spool events."},
        ael.Use(ref.component("app_host")) {purpose = "Reconciles custom app workers and blits their frames."},
        ael.Use(ref.component("codecs")) {purpose = "Extracts diff selection metadata for quoted notes."},
        ael.Use(ref.component("contracts")) {purpose = "Uses surface and input type contracts."},
        ael.Use(ref.component("declarative_ui")) {purpose = "Draws declarative UI tabs and enforces modal/protected ref checks."},
        ael.Use(ref.component("multiplexer")) {purpose = "Focuses origins, pastes structured feedback, and opens external files."},
        ael.Use(ref.component("workspace")) {purpose = "Reads active surfaces, captures notes, formats feedback, and loads demos."},
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) {reason = "The TUI shell is hosted by cli without importing CLI argument parsing."},
        ael.Forbid(ref.component("mcp")) {reason = "The TUI shell must not depend on the stdio MCP server."},
        ael.Forbid(ref.component("ipc")) {reason = "The shell reacts to WorkspaceStore mutations rather than managing Unix sockets directly."},
        ael.Forbid(ref.component("onboarding")) {reason = "The shell must not depend on setup wizards, hooks, or updater logic."},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("isolated_app_worker_protocol")]},
        ael.Forbid(ref.component("app_protocol")) {reason = "The shell delegates host-worker framing to app_host."},
    ]
    satisfies = [ref.requirement("companion_workspace"), ref.requirement("human_only_approval_gates")]
}

ael.Component("cli") {
    title = "CLI entrypoint and IPC dispatcher"
    runtime = "cli_binary"
    statement = "Parses subcommands, lazily loads command modules, launches the TUI process, and dispatches IPC requests to WorkspaceStore."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Reads, writes, and resets session activity spools."},
        ael.Use(ref.component("contracts")) {purpose = "Uses surface, request, and waiter type contracts."},
        ael.Use(ref.component("ipc")) {purpose = "Starts the Unix socket server and sends client requests."},
        ael.Use(ref.component("mcp")) {purpose = "Lazily starts the stdio MCP server for bypane mcp."},
        ael.Use(ref.component("multiplexer")) {purpose = "Resolves session keys, caller origins, and diagnostics."},
        ael.Use(ref.component("onboarding")) {purpose = "Lazily loads hook ingestion, setup, skill, MCP registration, and updater commands."},
        ael.Use(ref.component("shell")) {purpose = "Lazily mounts createBypaneUi and installs allowAgentStep in runApp."},
        ael.Use(ref.component("workspace")) {purpose = "Instantiates WorkspaceStore and loads demo surfaces."},
    ]
    satisfies = [ref.requirement("companion_workspace"), ref.requirement("stateless_cli_and_mcp")]
}

ael.Component("mcp") {
    title = "Stdio MCP gateway"
    runtime = "stdio_jsonrpc_server"
    statement = "Translates newline-delimited JSON-RPC MCP tool calls into local Unix socket IPC requests without hosting a second workspace."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Appends MCP activity events to the session spool before optional live delivery."},
        ael.Use(ref.component("config")) {purpose = "Reads and persists auto-dock settings for bypane_activity."},
        ael.Use(ref.component("contracts")) {purpose = "Uses IpcRequest and Present*Input wire contracts."},
        ael.Use(ref.component("ipc")) {purpose = "Sends IPC requests and checks socket path availability."},
        ael.Use(ref.component("multiplexer")) {purpose = "Captures caller origin and session diagnostics."},
        ael.Use(ref.component("onboarding")) {purpose = "Includes cached update notices and version metadata in tool results."},
    ]
    forbids = [
        ael.Forbid(ref.component("workspace")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("shell")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("declarative_ui")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("app_host")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("app_worker")) {per = [ref.decision("single_workspace_over_unix_socket")]},
        ael.Forbid(ref.component("cli")) {per = [ref.decision("single_workspace_over_unix_socket")]},
    ]
    satisfies = [ref.requirement("stateless_cli_and_mcp")]
}

ael.Component("onboarding") {
    title = "Setup, hooks, skills, and updates"
    runtime = "in_process_ts_module"
    statement = "Installs agent skills, MCP registrations, zero-token activity hooks, user setup preferences, and CLI package updates."
    uses = [
        ael.Use(ref.component("activity")) {purpose = "Appends hook-derived activity events to the session spool."},
        ael.Use(ref.component("config")) {purpose = "Reads and saves user preferences and cached update checks."},
        ael.Use(ref.component("ipc")) {purpose = "Forwards hook activity notifications over the session socket."},
        ael.Use(ref.component("multiplexer")) {purpose = "Detects terminal capabilities during setup and resolves hook session identity."},
        ael.Use(ref.component("shell")) {purpose = "Imports bypaneTheme in setup wizard prompts."},
    ]
    forbids = [
        ael.Forbid(ref.component("workspace")) {reason = "Setup, hook ingestion, and updater stay outside in-memory workspace state."},
        ael.Forbid(ref.component("declarative_ui")) {reason = "Onboarding does not render @json-render/tui specs."},
        ael.Forbid(ref.component("app_host")) {reason = "Onboarding does not manage custom app child workers."},
        ael.Forbid(ref.component("app_worker")) {reason = "Onboarding does not import custom app worker code."},
        ael.Forbid(ref.component("cli")) {reason = "Onboarding is loaded lazily by cli without importing cli back."},
        ael.Forbid(ref.component("mcp")) {reason = "Onboarding registers MCP configs without importing the runtime MCP server."},
        ael.Forbid(ref.component("codecs")) {reason = "Onboarding does not parse diffs or PNG buffers."},
        ael.Forbid(ref.component("app_protocol")) {reason = "Onboarding does not speak the custom app worker protocol."},
    ]
}

# File ownership bindings (all 25 src/*.ts files)

impl.Bind(ref.component("config")) {
    owns = [impl.glob("src/config.ts", purpose = "User config load and save persistence.")]
}

impl.Bind(ref.component("app_protocol")) {
    owns = [impl.glob("src/app-protocol.ts", purpose = "Host-worker message and frame protocol types.")]
}

impl.Bind(ref.component("contracts")) {
    owns = [impl.glob("src/types.ts", purpose = "Discriminated surface, IPC, and waiter outcome contracts.")]
}

impl.Bind(ref.component("codecs")) {
    owns = [
        impl.glob("src/png.ts", purpose = "Pure TypeScript PNG decoder."),
        impl.glob("src/diff.ts", purpose = "Unified diff parser and Git diff runner."),
    ]
}

impl.Bind(ref.component("multiplexer")) {
    owns = [
        impl.glob("src/multiplexer.ts", purpose = "Host detection, auto-docking, and feedback routing."),
        impl.glob("src/phux.ts", purpose = "Native phux socket/PID verification and untrusted paste."),
    ]
}

impl.Bind(ref.component("ipc")) {
    owns = [impl.glob("src/ipc.ts", purpose = "Unix socket framing, path cap, dock lockfile, and abort handling.")]
}

impl.Bind(ref.component("activity")) {
    owns = [
        impl.glob("src/activity.ts", purpose = "Bounded JSONL disk spool and phase folding engine."),
        impl.glob("src/activity-surface.ts", purpose = "Interactive activity rail layout and entry actions."),
    ]
}

impl.Bind(ref.component("workspace")) {
    owns = [
        impl.glob("src/state.ts", purpose = "WorkspaceStore, surface builders, waiter maps, and serialization."),
        impl.glob("src/demo.ts", purpose = "Built-in demo workspace surfaces and synthetic PNG/activity."),
    ]
}

impl.Bind(ref.component("declarative_ui")) {
    owns = [
        impl.glob("src/ui-surface.ts", purpose = "@json-render/tui session manager, modal tracking, and human-only guards."),
        impl.glob("src/primitives.ts", purpose = "Custom Slider, Toggle, Segmented, Timeline, and human-only Button primitives."),
    ]
}

impl.Bind(ref.component("app_host")) {
    owns = [impl.glob("src/app-host.ts", purpose = "Child worker manager, frame blitter, and focus/input relay.")]
}

impl.Bind(ref.component("app_worker")) {
    owns = [impl.glob("src/app-worker.ts", purpose = "Isolated child process executing custom tui-sdk modules.")]
}

impl.Bind(ref.component("shell")) {
    owns = [
        impl.glob("src/ui.ts", purpose = "Live TUI shell, surface dispatch, overlays, feedback, and allowAgentStep."),
        impl.glob("src/selection.ts", purpose = "Text drag/word selection state and line-range extraction."),
    ]
}

impl.Bind(ref.component("cli")) {
    owns = [impl.glob("src/cli.ts", purpose = "Command parser, lazy loader, runApp host, and createIpcHandler.")]
}

impl.Bind(ref.component("mcp")) {
    owns = [impl.glob("src/mcp.ts", purpose = "Stateless stdio JSON-RPC MCP server and tool routing.")]
}

impl.Bind(ref.component("onboarding")) {
    owns = [
        impl.glob("src/setup.ts", purpose = "Interactive setup wizard and skill/hooks/MCP subcommands."),
        impl.glob("src/hooks.ts", purpose = "Lifecycle hook installers and payload ingestion."),
        impl.glob("src/mcp-register.ts", purpose = "Agent harness MCP configuration discovery and registration."),
        impl.glob("src/skill.ts", purpose = "Embedded bypane SKILL.md installer."),
        impl.glob("src/update.ts", purpose = "Cached npm update checker and package-manager updater."),
    ]
}

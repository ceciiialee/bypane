import ael
import ael.impl
import ael.ref

# Interfaces

ael.Interface("ipc_unix_socket_wire") {
    title = "Unix socket newline-JSON IPC"
    mechanism = "wire"
    compatibility = "internal IpcRequest/IpcResponse newline-delimited JSON"
    delivery = "ordered per connection; one response line per request line"
    statement = "Carries stateless client requests and responses between CLI or MCP callers and the live TUI process."
    description = "Uses UTF-8 newline-delimited JSON over a per-user local Unix domain socket with AbortSignal cancellation on socket close or error."
    preserves = [
        ref.invariant("ipc_socket_permissions"),
        ref.invariant("ipc_socket_path_cap"),
        ref.invariant("ipc_disconnect_abort"),
    ]
}

ael.Interface("mcp_stdio_jsonrpc") {
    title = "MCP stdio JSON-RPC protocol"
    mechanism = "wire"
    compatibility = "MCP 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05"
    delivery = "newline-delimited JSON-RPC 2.0 over stdin and stdout"
    statement = "Exposes bypane workspace operations as stateless MCP tools over standard input and output without an SDK."
    description = "Negotiates protocolVersion from PROTOCOL_VERSIONS, serves initialize, ping, tools/list, and tools/call, and forwards requests over local Unix socket IPC."
    preserves = [
        ref.invariant("mcp_readonly_no_autodock"),
    ]
}

ael.Interface("mux_host_adapter") {
    title = "Terminal host adapter contract"
    mechanism = "plugin"
    delivery = "synchronous host CLI or AppleScript invocations with timeouts"
    statement = "Abstracts session scoping, caller origin detection, pane splitting, feedback pasting, and focus across supported terminal hosts."
    description = "Supports phux, Herdr, Rex, tmux, and Ghostty on macOS, returning structured ok/via/error results without leaking cross-backend state."
    preserves = [
        ref.invariant("phux_no_cross_backend_fallback"),
        ref.invariant("phux_untrusted_paste_sanitized"),
        ref.invariant("rex_no_duplicate_pane"),
    ]
}

# Measures

ael.Measure("ipc_socket_path_bytes") {
    title = "Unix socket path byte length"
    unit = "bytes"
    scope = [ref.component("ipc").operation("socket_path")]
    statement = "Measures the UTF-8 byte length of any generated Unix domain socket path before binding or connecting."
    description = "Capped at MAX_SOCKET_PATH_BYTES (103) to fit within macOS/BSD sockaddr_un.sun_path (104 bytes including NUL) and Linux (108 bytes)."
}

# Configs

ael.Config(ref.component("config"), "auto_dock") {
    title = "Auto-dock companion pane"
    set_at = "dynamic"
    values = ["true", "false"]
    default = "true"
    statement = "Controls whether mutating CLI and MCP requests automatically split a companion pane when no socket is listening."
    description = "Stored as autoDock in ~/.config/bypane/config.json and re-read dynamically by sendIpc before calling autoDockPane."
}

ael.Config(ref.component("config"), "activity_auto_dock") {
    title = "Auto-open activity pane"
    set_at = "dynamic"
    values = ["true", "false"]
    default = "true"
    statement = "Controls whether substantive hook activity events may automatically open the companion Activity pane once."
    description = "Stored as activityAutoDock in ~/.config/bypane/config.json and toggled persistently by bypane_activity({ autoOpen })."
}

ael.Config(ref.component("config"), "split_direction") {
    title = "Companion pane split direction"
    set_at = "dynamic"
    values = ["right", "left", "below", "above"]
    default = "right"
    statement = "Selects which edge of the caller pane receives a newly auto-docked bypane companion split."
    description = "Stored as splitDirection in ~/.config/bypane/config.json; phux auto-dock supports only right or below."
}

# States

ael.State(ref.component("ipc"), "socket_lock") {
    title = "Per-user socket and dock lockfile"
    form = "store"
    persistence = "disk"
    access = "owner_only"
    concurrency = "atomic"
    statement = "Coordinates a single live Unix socket server and prevents concurrent callers from racing to auto-dock duplicate panes."
    description = "Stores <session>.sock with mode 0600 inside a 0700 bypane-<uid> directory alongside an O_EXCL (.dock.lock) file whose stale threshold is 5000 ms."
    preserves = [
        ref.invariant("ipc_socket_permissions"),
        ref.invariant("ipc_socket_path_cap"),
    ]
}

ael.State(ref.component("config"), "user_config") {
    title = "User configuration file"
    form = "store"
    persistence = "disk"
    access = "shared_read"
    statement = "Persists user-level docking, activity auto-open, update check, and split layout preferences across CLI and MCP invocations."
    description = "Stored as formatted JSON at $XDG_CONFIG_HOME/bypane/config.json or ~/.config/bypane/config.json; malformed or missing files fall back to DEFAULT_CONFIG."
}

# Operations: config

ael.Operation(ref.component("config"), "load_config") {
    title = "Load user configuration"
    effects = ["io"]
    reads = [ref.component("config").state("user_config")]
    statement = "Reads user preferences from disk and fills missing or invalid fields from DEFAULT_CONFIG."
    description = "Validates splitDirection against the four legal directions, clamps splitRatio to 20..80, and returns a shallow default copy on parse errors."
}

ael.Operation(ref.component("config"), "save_config") {
    title = "Save user configuration"
    effects = ["io"]
    writes = [ref.component("config").state("user_config")]
    statement = "Writes formatted JSON user configuration to disk after ensuring the parent config directory exists."
    description = "Creates parent directories recursively via mkdirSync and writes pretty-printed UTF-8 JSON with a trailing newline."
}

# Operations: ipc

ael.Operation(ref.component("ipc"), "socket_dir") {
    title = "Ensure per-user socket directory"
    effects = ["io"]
    writes = [ref.component("ipc").state("socket_lock")]
    statement = "Creates and locks down the per-UID temporary directory that holds session Unix sockets and dock lockfiles."
    description = "Resolves bypane-<uid> under tmpdir() (or caller baseDir) with mode 0700 and re-applies chmodSync(0o700) best-effort."
    preserves = [ref.invariant("ipc_socket_permissions")]
}

ael.Operation(ref.component("ipc"), "socket_path") {
    title = "Derive bounded socket path"
    calls = [ref.component("ipc").operation("socket_dir")]
    statement = "Maps a session key to a deterministic Unix socket path that never exceeds MAX_SOCKET_PATH_BYTES."
    description = "Sanitizes up to 72 characters first, hashes the full session key with SHA-256 (12 hex chars) when too long, and falls back to /tmp/bypane-<uid> if baseDir exceeds the cap."
    preserves = [ref.invariant("ipc_socket_path_cap")]
}

ael.Operation(ref.component("ipc"), "start_ipc_server") {
    title = "Start session Unix socket server"
    interface = ref.interface("ipc_unix_socket_wire")
    calls = [ref.component("ipc").operation("socket_path")]
    effects = ["io", "blocking"]
    writes = [ref.component("ipc").state("socket_lock")]
    statement = "Binds a newline-JSON Unix domain socket server and aborts active handlers when a client disconnects."
    description = "Unlinks stale sockets, applies chmod 0600 on listen, creates one AbortController per in-flight request, aborts all on socket close/error, and removes the socket on close or process exit."
    preserves = [
        ref.invariant("ipc_socket_permissions"),
        ref.invariant("ipc_disconnect_abort"),
    ]
}

ael.Operation(ref.component("ipc"), "send_ipc") {
    title = "Send IPC request with retry"
    interface = ref.interface("ipc_unix_socket_wire")
    calls = [
        ref.component("ipc").operation("socket_path"),
        ref.component("config").operation("load_config"),
        ref.component("multiplexer").operation("auto_dock_pane"),
    ]
    effects = ["io", "blocking"]
    reads = [ref.component("ipc").state("socket_lock")]
    writes = [ref.component("ipc").state("socket_lock")]
    statement = "Sends one request over the session socket and optionally auto-docks and retries if no server is listening."
    description = "Uses 5000 ms default timeout for regular ops and req.timeoutMs + 2000 ms (or unbounded) for ask_wait/ui_wait/app_wait. On ENOENT/ECONNREFUSED, cleans stale sockets, acquires .dock.lock via O_EXCL, spawns once, and polls every 60 ms up to 4000 ms."
    errors = {
        timeout = "Rejects when no response line arrives before timeoutMs."
        not_running = "Throws when no socket exists and auto-dock is disabled or unsupported."
        dock_failed = "Throws when autoDockPane fails or the socket does not appear within 4s."
    }
}

# Operations: multiplexer

ael.Operation(ref.component("multiplexer"), "resolve_session_key") {
    title = "Resolve workspace session key"
    interface = ref.interface("mux_host_adapter")
    statement = "Computes the canonical workspace session identifier from explicit overrides, terminal host identity, or working directory hash."
    description = "Checks --session/BYPANE_SESSION, phux server+session hash, Herdr tab/pane, Rex window/block, tmux window, Ghostty tab, and finally a 12-hex SHA-256 hash of cwd."
    preserves = [ref.invariant("phux_no_cross_backend_fallback")]
}

ael.Operation(ref.component("multiplexer"), "detect_caller_origin") {
    title = "Detect caller pane origin"
    interface = ref.interface("mux_host_adapter")
    statement = "Captures the active multiplexer kind, pane identifier, and phux instance metadata for feedback routing."
    description = "Stops at phux whenever PHUX_TERMINAL_ID is set so a broken phux environment never falls through to an enclosing mux."
    preserves = [ref.invariant("phux_no_cross_backend_fallback")]
}

ael.Operation(ref.component("multiplexer"), "auto_dock_pane") {
    title = "Auto-dock companion split pane"
    interface = ref.interface("mux_host_adapter")
    calls = [ref.component("config").operation("load_config")]
    effects = ["io", "blocking"]
    statement = "Splits a new companion pane running bypane inside the active terminal host without stealing caller focus."
    description = "Dispatches to phux, Herdr, Rex, tmux, or Ghostty using selfLaunchArgs and config splitDirection/splitRatio; Rex checks rexWindowHasBypane to prevent duplicate panes."
    preserves = [
        ref.invariant("phux_no_cross_backend_fallback"),
        ref.invariant("rex_no_duplicate_pane"),
    ]
}

ael.Operation(ref.component("multiplexer"), "send_to_origin_pane") {
    title = "Send feedback to origin pane"
    interface = ref.interface("mux_host_adapter")
    calls = [ref.component("multiplexer").operation("phux_paste")]
    effects = ["io"]
    statement = "Pastes formatted human feedback into the originating terminal pane without pressing Enter to submit."
    description = "Delegates phux origins to pasteToPhux, normalizes CRLF to LF for Herdr and Ghostty, appends a blank line for chat composers on non-phux hosts, and returns clipboard fallback when no mux pane exists."
    preserves = [
        ref.invariant("phux_no_cross_backend_fallback"),
        ref.invariant("phux_untrusted_paste_sanitized"),
    ]
}

ael.Operation(ref.component("multiplexer"), "phux_paste") {
    title = "Verify and paste to phux"
    interface = ref.interface("mux_host_adapter")
    effects = ["io"]
    statement = "Verifies phux socket and child process identity before sending sanitized feedback via untrusted paste."
    description = "Checks PHUX_SOCKET realpath matches origin.phux.socket, verifies recordKey format and matching pid:start_ms instance via phux resource show, replaces line breaks with ' · ' and control chars with spaces, and invokes phux paste --untrusted."
    preserves = [
        ref.invariant("phux_no_cross_backend_fallback"),
        ref.invariant("phux_untrusted_paste_sanitized"),
    ]
}

# Operations: mcp

ael.Operation(ref.component("mcp"), "handle_tool_call") {
    title = "Route MCP tool call"
    interface = ref.interface("mcp_stdio_jsonrpc")
    calls = [
        ref.component("config").operation("load_config"),
        ref.component("config").operation("save_config"),
        ref.component("ipc").operation("send_ipc"),
        ref.component("ipc").operation("socket_path"),
        ref.component("multiplexer").operation("detect_caller_origin"),
    ]
    effects = ["io"]
    statement = "Validates MCP tool arguments, translates them into IpcRequest payloads, and controls auto-dock eligibility per tool."
    description = "Only mutating presentation tools (bypane_present, bypane_ui, bypane_app, bypane_ask, and bypane_activity with open: true) allow autoDock. Read-only, existing-surface, and close tools (bypane_list, bypane_state, bypane_close, bypane_snapshot, bypane_append_log, bypane_act) pass autoDock: false."
    preserves = [ref.invariant("mcp_readonly_no_autodock")]
}

ael.Operation(ref.component("mcp"), "serve_mcp_stdio") {
    title = "Serve stdio MCP JSON-RPC loop"
    interface = ref.interface("mcp_stdio_jsonrpc")
    calls = [ref.component("mcp").operation("handle_tool_call")]
    effects = ["io", "blocking"]
    statement = "Parses newline-delimited JSON-RPC messages from stdin and writes protocol responses to stdout for the session."
    description = "Handles initialize, ping, tools/list, and tools/call directly over process.stdin/stdout with TextDecoder streaming line framing; ignores notifications where id is null."
}

# Operations: cli

ael.Operation(ref.component("cli"), "create_ipc_handler") {
    title = "Dispatch IPC requests to store"
    interface = ref.interface("ipc_unix_socket_wire")
    statement = "Routes decoded IPC operations to WorkspaceStore or the agent driver and forwards caller AbortSignal to waiters."
    description = "Handles ping, present, activity_event, append_log, ask_wait, ui_wait, app_wait, list, get_state, focus, close, snapshot, and act, triggering UI redraws after mutations."
    preserves = [ref.invariant("ipc_disconnect_abort")]
}

ael.Operation(ref.component("cli"), "stream_log") {
    title = "Stream readable input into log"
    calls = [ref.component("ipc").operation("send_ipc")]
    effects = ["io", "blocking"]
    statement = "Flushes the first complete log line immediately, batches subsequent lines, and flushes trailing text at EOF."
    description = "Creates the log surface on the first batch with autoDock enabled, appends later chunks every batchMs (default 50 ms) or 200 lines with autoDock: false, and sends fallbackLines on empty streams."
}

# Flows

ael.Flow("ipc_autodock_retry") {
    title = "Auto-dock with lockfile retry"
    mode = "recovery"
    trigger = ref.component("ipc").operation("send_ipc")
    recovers = [ref.component("ipc").operation("send_ipc")]
    effects = ["io", "blocking"]
    steps = [
        ael.Step(ref.component("ipc").operation("socket_path")) { action = "Compute bounded session socket path" },
        "Attempt initial Unix socket request via sendOnce",
        "On ENOENT/ECONNREFUSED, unlink stale socket and acquire .dock.lock via O_EXCL (5s stale expiry)",
        ael.Step(ref.component("multiplexer").operation("auto_dock_pane")) { action = "Lock holder spawns companion pane once" },
        "Poll socket readiness every 60 ms up to 4000 ms, retry request, and release lock in finally",
    ]
    statement = "Recovers from a missing or stale session socket by coordinating one auto-dock split and retrying."
    preserves = [ref.invariant("rex_no_duplicate_pane")]
}

ael.Flow("ipc_request_dispatch_abort") {
    title = "IPC request dispatch and disconnect abort"
    mode = "pipeline"
    trigger = ref.component("ipc").operation("start_ipc_server")
    effects = ["io", "blocking"]
    steps = [
        ael.Step(ref.component("ipc").operation("start_ipc_server")) { action = "Parse newline-JSON request and allocate per-request AbortController" },
        ael.Step(ref.component("cli").operation("create_ipc_handler")) { action = "Dispatch request to WorkspaceStore with ctx.signal" },
        "Write serialized IpcResponse line if socket is still open and not aborted",
        "Abort all active AbortControllers on socket close or error so waiters clean up without marking human cancel",
    ]
    statement = "Dispatches Unix socket requests with per-request abort signals that clean up waiters on client disconnect."
    preserves = [ref.invariant("ipc_disconnect_abort")]
}

# Invariants

ael.Invariant("ipc_socket_permissions") {
    title = "Restrict Unix socket permissions"
    category = "security"
    scope = [ref.component("ipc")]
    assumes = [ref.assumption("ipc_fs_perms_sole_auth")]
    statement = "Creates per-user socket directories with mode 0700 and binds session Unix sockets with mode 0600."
    description = "Prevents other local users on the host from connecting to or hijacking a session IPC socket or its lockfile directory."
}

ael.Invariant("ipc_socket_path_cap") {
    title = "Cap Unix socket path length"
    category = "safety"
    scope = [ref.component("ipc")]
    bounds = [
        ael.Bound {
            measure = ref.measure("ipc_socket_path_bytes")
            op = "<="
            limit = 103
        },
    ]
    statement = "Ensures every Unix socket path stays at or below 103 UTF-8 bytes across macOS, BSD, and Linux."
    description = "Falls back from sanitized session name to a 12-hex SHA-256 hash and then to /tmp/bypane-<uid> when the temporary directory path is too long."
}

ael.Invariant("ipc_disconnect_abort") {
    title = "Abort waiters on client disconnect"
    category = "safety"
    scope = [ref.component("ipc")]
    statement = "Aborts in-flight IPC waiter signals when a client socket closes without marking the surface as human-cancelled."
    description = "Prevents orphaned blocking ask_wait, ui_wait, and app_wait promises from suppressing local-save semantics after the caller disappears."
}

ael.Invariant("phux_no_cross_backend_fallback") {
    title = "Never fall back from phux"
    category = "security"
    scope = [ref.component("multiplexer")]
    assumes = [ref.assumption("phux_test_opt_in_env")]
    statement = "Prevents phux sessions from falling through to an enclosing multiplexer when PHUX_TERMINAL_ID is present."
    description = "Keeps session keys, caller origins, auto-docking, and feedback pastes strictly scoped to the verified phux server socket and pane instance."
}

ael.Invariant("phux_untrusted_paste_sanitized") {
    title = "Sanitize untrusted phux paste payloads"
    category = "security"
    scope = [ref.component("multiplexer")]
    assumes = [ref.assumption("phux_test_opt_in_env")]
    statement = "Strips line breaks and control characters and invokes phux paste with --untrusted for every feedback payload."
    description = "Protects raw-mode shells and agent composers from injected Enter keys or escape sequences even when bracketed paste (DEC 2004) is disabled."
}

ael.Invariant("rex_no_duplicate_pane") {
    title = "Prevent duplicate Rex companion panes"
    category = "consistency"
    scope = [ref.component("multiplexer")]
    statement = "Checks for an existing placed bypane block in the Rex window before spawning another companion pane."
    description = "Introduced in commit 414a62a alongside .dock.lock so concurrent sends and mismatched rex-* session keys do not open duplicate panes."
}

ael.Invariant("mcp_readonly_no_autodock") {
    title = "Never auto-dock on read-only ops"
    category = "safety"
    scope = [ref.component("mcp")]
    statement = "Prevents list, state, close, snapshot, append_log, and act MCP calls from auto-docking a new companion pane when offline."
    description = "handleMcpToolCall enables autoDock only for bypane_present, bypane_ui, bypane_app, bypane_ask, and bypane_activity with explicit open: true."
}

# Decisions

ael.Decision("mcp_handrolled_stdio") {
    title = "Hand-roll stdio MCP without SDK"
    statement = "Implements the MCP stdio JSON-RPC server directly over Node streams instead of pulling an external MCP SDK."
    rationale = "bypane exposes 11 small tool schemas forwarded straight to Unix socket IPC, so hand-rolled framing keeps dependencies minimal and startup fast."
    motivated_by = [ref.requirement("stateless_cli_and_mcp"), ref.constraint("node24_esm_runtime")]
    governs = [ref.component("mcp")]
    assumes = [ref.assumption("mcp_no_cancel_forwarding")]
}

ael.Decision("cli_lazy_dynamic_imports") {
    title = "Lazily load CLI command modules"
    statement = "Loads TUI, workspace, demo, hook, setup, and MCP modules via dynamic import only for the selected subcommand."
    rationale = "PR #4 (commit c3f0724) replaced static top-level imports in src/cli.ts so thin CLI commands like ping, list, md, or hook avoid booting tui, ui.ts, state.ts, and setup.ts."
    motivated_by = [ref.requirement("stateless_cli_and_mcp")]
    governs = [ref.component("cli")]
}

# Assumptions

ael.Assumption("ipc_fs_perms_sole_auth") {
    title = "Filesystem perms authenticate IPC"
    statement = "Unix socket directory (0700) and file (0600) permissions provide the sole local authentication boundary for IPC callers."
    if_broken = "Any same-UID process on the host (or other users on filesystems ignoring POSIX modes) can send arbitrary IPC requests to the live workspace."
}

ael.Assumption("mcp_no_cancel_forwarding") {
    title = "MCP ignores cancellation notifications"
    statement = "serveMcpStdio drops JSON-RPC notifications without an id and does not forward MCP cancellation requests over IPC."
    if_broken = "Cancelled MCP tool calls keep waiting on the Unix socket until the human responds, the timeout expires, or stdio closes."
}

ael.Assumption("phux_test_opt_in_env") {
    title = "phux tests require opt-in env"
    statement = "End-to-end phux adapter tests run only when BYPANE_TEST_PHUX=1 is set with a phux binary installed."
    if_broken = "Default node --test runs skip live phux socket, session, and untrusted paste verification."
}

# Implementation bindings (code anchors and verifiers)

impl.Bind(ref.interface("ipc_unix_socket_wire")) {
    code = [impl.symbol("IpcRequest"), impl.symbol("IpcResponse")]
}

impl.Bind(ref.component("ipc").state("socket_lock")) {
    code = [
        impl.symbol("socketDir"),
        impl.symbol("acquireDockLock"),
        impl.symbol("releaseDockLock"),
    ]
}

impl.Bind(ref.component("config").state("user_config")) {
    code = [
        impl.symbol("BypaneConfig"),
        impl.symbol("DEFAULT_CONFIG"),
        impl.symbol("configPath"),
    ]
}

impl.Bind(ref.component("config").config("auto_dock")) {
    code = [impl.symbol("DEFAULT_CONFIG")]
}

impl.Bind(ref.component("config").config("activity_auto_dock")) {
    code = [impl.symbol("DEFAULT_CONFIG")]
}

impl.Bind(ref.component("config").config("split_direction")) {
    code = [impl.symbol("SplitDirection")]
}

impl.Bind(ref.component("config").operation("load_config")) {
    code = [impl.symbol("loadConfig")]
    verified_by = [impl.symbol("skill_repo_file_matches_embedded_skill_md_installs_removes_safely_and_setup_wizard_persists_config")]
}

impl.Bind(ref.component("config").operation("save_config")) {
    code = [impl.symbol("saveConfig")]
    verified_by = [impl.symbol("skill_repo_file_matches_embedded_skill_md_installs_removes_safely_and_setup_wizard_persists_config")]
}

impl.Bind(ref.component("ipc").operation("socket_dir")) {
    code = [impl.symbol("socketDir")]
}

impl.Bind(ref.component("ipc").operation("socket_path")) {
    code = [impl.symbol("socketPathFor"), impl.symbol("MAX_SOCKET_PATH_BYTES")]
    verified_by = [impl.symbol("socketpathfor_caps_unix_socket_paths_at_max_socket_path_bytes")]
}

impl.Bind(ref.component("ipc").operation("start_ipc_server")) {
    code = [impl.symbol("startIpcServer"), impl.symbol("createLineParser")]
    verified_by = [
        impl.symbol("unix_socket_ipc_and_mcp_tool_bridge_work_end_to_end_including_blocking_ask"),
        impl.symbol("blocking_ui_wait_honors_deadlines_beyond_5s_handles_short_timeouts_cleans_up_disconnected_callers_and_distinguishes_saved_locally_from_delivered"),
    ]
}

impl.Bind(ref.component("ipc").operation("send_ipc")) {
    code = [impl.symbol("sendIpc"), impl.symbol("sendOnce")]
    verified_by = [
        impl.symbol("unix_socket_ipc_and_mcp_tool_bridge_work_end_to_end_including_blocking_ask"),
        impl.symbol("rex_auto_dock_prevents_duplicate_bypane_panes_on_concurrent_sends_and_existing_window_panes"),
    ]
}

impl.Bind(ref.component("multiplexer").operation("resolve_session_key")) {
    code = [impl.symbol("resolveSessionKey"), impl.symbol("phuxSessionKey")]
    verified_by = [
        impl.symbol("herdr_native_detection_resolves_tab_scoped_session_caller_origin_auto_dock_and_header_badge"),
        impl.symbol("ghostty_native_detection_probes_the_caller_surface_scopes_session_per_tab_docks_pushes_back_and_focuses"),
        impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin"),
    ]
}

impl.Bind(ref.component("multiplexer").operation("detect_caller_origin")) {
    code = [impl.symbol("detectCallerOrigin"), impl.symbol("phuxOrigin")]
    verified_by = [
        impl.symbol("herdr_native_detection_resolves_tab_scoped_session_caller_origin_auto_dock_and_header_badge"),
        impl.symbol("ghostty_native_detection_probes_the_caller_surface_scopes_session_per_tab_docks_pushes_back_and_focuses"),
        impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin"),
    ]
}

impl.Bind(ref.component("multiplexer").operation("auto_dock_pane")) {
    code = [
        impl.symbol("autoDockPane"),
        impl.symbol("canAutoDock"),
        impl.symbol("dockPhux"),
        impl.symbol("rexWindowHasBypane"),
        impl.symbol("parseRexWindowHasBypane"),
    ]
    verified_by = [
        impl.symbol("ghostty_native_detection_probes_the_caller_surface_scopes_session_per_tab_docks_pushes_back_and_focuses"),
        impl.symbol("rex_auto_dock_prevents_duplicate_bypane_panes_on_concurrent_sends_and_existing_window_panes"),
        impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin"),
    ]
}

impl.Bind(ref.component("multiplexer").operation("send_to_origin_pane")) {
    code = [impl.symbol("sendToOriginPane")]
    verified_by = [
        impl.symbol("ghostty_native_detection_probes_the_caller_surface_scopes_session_per_tab_docks_pushes_back_and_focuses"),
        impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin"),
    ]
}

impl.Bind(ref.component("multiplexer").operation("phux_paste")) {
    code = [impl.symbol("pasteToPhux")]
    verified_by = [impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin")]
}

impl.Bind(ref.component("mcp").operation("handle_tool_call")) {
    code = [impl.symbol("handleMcpToolCall")]
    verified_by = [
        impl.symbol("unix_socket_ipc_and_mcp_tool_bridge_work_end_to_end_including_blocking_ask"),
        impl.symbol("mcp_present_returns_compact_receipt_1_kb_for_readme_while_bypane_state_preserves_full_content_and_diagnostics_detect_stale_origin_session_overrides"),
    ]
}

impl.Bind(ref.component("mcp").operation("serve_mcp_stdio")) {
    code = [impl.symbol("serveMcpStdio"), impl.symbol("PROTOCOL_VERSIONS")]
    unverified = [impl.Gap { reason = "No automated test exercises the raw stdio JSON-RPC initialize/ping/tools/list/tools/call loop over stdin/stdout." }]
}

impl.Bind(ref.component("cli").operation("create_ipc_handler")) {
    code = [impl.symbol("createIpcHandler")]
    verified_by = [
        impl.symbol("unix_socket_ipc_and_mcp_tool_bridge_work_end_to_end_including_blocking_ask"),
        impl.symbol("blocking_ui_wait_honors_deadlines_beyond_5s_handles_short_timeouts_cleans_up_disconnected_callers_and_distinguishes_saved_locally_from_delivered"),
    ]
}

impl.Bind(ref.component("cli").operation("stream_log")) {
    code = [impl.symbol("streamReadableToLog")]
    verified_by = [impl.symbol("cli_log_streaming_flushes_first_line_before_eof_flushes_final_partial_line_and_caps_retained_log_history")]
}

impl.Bind(ref.measure("ipc_socket_path_bytes")) {
    verified_by = [impl.symbol("socketpathfor_caps_unix_socket_paths_at_max_socket_path_bytes")]
}

impl.Bind(ref.invariant("ipc_socket_permissions")) {
    unverified = [impl.Gap { reason = "No automated test asserts 0700 directory mode or 0600 socket file mode bits on disk." }]
}

impl.Bind(ref.invariant("ipc_socket_path_cap")) {
    verified_by = [impl.symbol("socketpathfor_caps_unix_socket_paths_at_max_socket_path_bytes")]
}

impl.Bind(ref.invariant("ipc_disconnect_abort")) {
    verified_by = [impl.symbol("blocking_ui_wait_honors_deadlines_beyond_5s_handles_short_timeouts_cleans_up_disconnected_callers_and_distinguishes_saved_locally_from_delivered")]
}

impl.Bind(ref.invariant("phux_no_cross_backend_fallback")) {
    verified_by = [impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin")]
    unverified = [impl.Gap { reason = "test/phux.test.ts is skipped unless BYPANE_TEST_PHUX=1 with a local phux binary." }]
}

impl.Bind(ref.invariant("phux_untrusted_paste_sanitized")) {
    verified_by = [impl.symbol("phux_auto_docks_a_real_companion_and_pastes_feedback_only_to_its_origin")]
    unverified = [impl.Gap { reason = "test/phux.test.ts is skipped unless BYPANE_TEST_PHUX=1 with a local phux binary." }]
}

impl.Bind(ref.invariant("rex_no_duplicate_pane")) {
    verified_by = [impl.symbol("rex_auto_dock_prevents_duplicate_bypane_panes_on_concurrent_sends_and_existing_window_panes")]
}

impl.Bind(ref.invariant("mcp_readonly_no_autodock")) {
    verified_by = [impl.symbol("mcp_present_returns_compact_receipt_1_kb_for_readme_while_bypane_state_preserves_full_content_and_diagnostics_detect_stale_origin_session_overrides")]
    unverified = [impl.Gap { reason = "Offline no-auto-dock behavior is asserted for bypane_list; bypane_state, bypane_close, bypane_snapshot, bypane_append_log, and bypane_act autoDock: false paths are not individually tested against a missing socket." }]
}

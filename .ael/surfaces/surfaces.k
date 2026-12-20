import ael
import ael.impl
import ael.ref

# Interfaces

ael.Interface("app_host_worker_protocol") {
    title = "Host-worker app message protocol"
    mechanism = "wire"
    delivery = "ordered per child Node IPC channel"
    statement = "Defines typed host-to-worker commands, worker-to-host events, serialized cell frames, and the custom app context contract."
    description = "Uses Node child_process IPC with advanced serialization to transmit Uint32Array/Uint8Array frame buffers, incremental style tables, cursor positions, focus metadata, and app lifecycle messages."
}

ael.Interface("ui_json_render_catalog") {
    title = "Declarative UI widget catalog"
    mechanism = "plugin"
    statement = "Exposes standard @json-render/tui widgets alongside custom Slider, Toggle, Segmented, and Timeline controls to declarative specs."
    description = "Merges standardComponents from @json-render/tui with four bypane control renderers bound through ComponentRenderContext state bindings and change events."
}

ael.Interface("shell_agent_step_gate") {
    title = "Shell agent-step authorization hook"
    mechanism = "api"
    statement = "Filters every tui/agent action before execution to block automated submission of human-only prompts, dialogs, and notes."
    description = "Installed via createBypaneUi's returned allowAgentStep callback when the CLI mounts the live tui/agent driver."
    preserves = [ref.invariant("shell_human_only_agent_gate")]
}

# States

ael.State(ref.component("declarative_ui"), "ui_session_state") {
    title = "Per-tab declarative UI sessions"
    form = "model"
    persistence = "memory"
    access = "owner_only"
    concurrency = "single_owner"
    statement = "Tracks live TuiSession instances, unique frame serials, subscriptions, and live rendered modal trap flags per UI tab."
    description = "UiSessionManager maps each ui surface ID to a ManagedSession whose frameSerial starts at 1_000_000 and whose renderedOpenModal flag updates on every drawUiSurface pass."
    preserves = [
        ref.invariant("ui_per_tab_widget_serials"),
        ref.invariant("ui_live_modal_trap_tracking"),
        ref.invariant("ui_strip_watch_human_actions"),
    ]
}

ael.State(ref.component("app_host"), "app_worker_state") {
    title = "Managed custom app workers"
    form = "model"
    persistence = "memory"
    access = "owner_only"
    concurrency = "single_owner"
    phases = ["starting", "running", "paused", "exited", "error", "disposed"]
    statement = "Tracks forked child processes, temporary inline modules, incremental style maps, and latest serialized frames per app tab."
    description = "AppHostManager reconciles worker active flags when tabs switch, pauses background workers to eliminate idle CPU, and tears down children on close or host exit."
    transitions = [
        ael.Transition {
            from = "starting"
            to = "running"
            via = [ref.component("app_host").operation("sync_workers")]
            condition = "Worker sends ready or initial frame message."
        },
        ael.Transition {
            from = "running"
            to = "paused"
            via = [ref.component("app_host").operation("reconcile_workers")]
            condition = "Tab loses active focus."
        },
        ael.Transition {
            from = "paused"
            to = "running"
            via = [ref.component("app_host").operation("reconcile_workers")]
            condition = "Tab regains active focus."
        },
        ael.Transition {
            from = "running"
            to = "exited"
            via = [ref.component("app_host").operation("dispose_workers")]
            condition = "Worker exits cleanly or host stops it."
        },
        ael.Transition {
            from = "starting"
            to = "error"
            via = [ref.component("app_host").operation("sync_workers")]
            condition = "Module resolution or worker initialization fails."
        },
        ael.Transition {
            from = "running"
            to = "error"
            via = [ref.component("app_host").operation("sync_workers")]
            condition = "Worker throws an uncaught runtime error or exits non-zero."
        },
        ael.Transition {
            from = "running"
            to = "disposed"
            via = [ref.component("app_host").operation("dispose_workers")]
            condition = "Host calls disposeAll during shutdown."
        },
        ael.Transition {
            from = "paused"
            to = "disposed"
            via = [ref.component("app_host").operation("dispose_workers")]
            condition = "Host calls disposeAll during shutdown."
        },
    ]
}

# Operations

ael.Operation(ref.component("shell"), "create_bypane_ui") {
    title = "Create interactive shell controller"
    statement = "Instantiates the shell view, keyboard router, allowAgentStep policy, and session disposal hooks for one WorkspaceStore."
    description = "Owns per-surface render caches, note and help overlay flags, UiSessionManager, and AppHostManager while returning view, keys, allowAgentStep, and dispose."
    satisfies = [ref.requirement("companion_workspace")]
}

ael.Operation(ref.component("shell"), "allow_agent_step") {
    title = "Authorize agent automation step"
    interface = ref.interface("shell_agent_step_gate")
    statement = "Decides whether tui/agent may execute a targeted or untargeted step against the currently active surface."
    description = "Restricts ask-* refs to highlight/focus, ui-submit-* and protected UI refs to focus, denies note-* and dialog refs, and blocks untargeted input while ask, UI, or app gates are pending."
    preserves = [ref.invariant("shell_human_only_agent_gate")]
    satisfies = [ref.requirement("human_only_approval_gates")]
}

ael.Operation(ref.component("shell"), "route_shell_shortcuts") {
    title = "Route workspace feedback actions"
    statement = "Coordinates Escape, reserved Ctrl shortcuts, and single-key feedback actions without leaking host chrome keys into embedded widgets."
    description = "Handles Ctrl+E/Alt+N, Ctrl+S, Ctrl+O, Ctrl+W, Ctrl+F, releases s from checklist and table typeahead, and intercepts reserved shortcuts before forwarding keys to custom app workers."
    preserves = [
        ref.invariant("shell_reserved_app_shortcuts"),
        ref.invariant("shell_checklist_table_release_s"),
    ]
}

ael.Operation(ref.component("shell"), "selection_extract") {
    title = "Extract and paint text selections"
    statement = "Normalizes drag-selection coordinates, slices grapheme-aware display columns, joins wrapped prose, and overlays highlight styles onto rendered cells."
    description = "Operates on already-drawn frame cells without mutating characters so quoted notes and clipboard copies preserve exact visible text."
}

ael.Operation(ref.component("declarative_ui"), "draw_ui_surface") {
    title = "Draw declarative UI surface"
    interface = ref.interface("ui_json_render_catalog")
    statement = "Ensures the tab's TuiSession is synced, renders it through a sub-rect Frame proxy, and records live modal traps."
    description = "Splits status banner, padded body, and notes strip, executes renderSession with a per-tab frameSerial, and updates renderedOpenModal by comparing frame.traps.length before and after render."
    reads = [ref.component("declarative_ui").state("ui_session_state")]
    writes = [ref.component("declarative_ui").state("ui_session_state")]
    preserves = [
        ref.invariant("ui_per_tab_widget_serials"),
        ref.invariant("ui_live_modal_trap_tracking"),
    ]
    satisfies = [ref.requirement("declarative_generative_ui")]
}

ael.Operation(ref.component("declarative_ui"), "is_human_only_ref") {
    title = "Classify human-only element refs"
    statement = "Checks whether a target ref corresponds to a pending confirmation accept control or an element bound to submit, exit, or send."
    description = "Checks exact element keys first so sibling elements with shared prefixes are not falsely blocked, then matches repeated refs using hyphen, colon, hash, or slash suffixes."
    reads = [ref.component("declarative_ui").state("ui_session_state")]
    preserves = [ref.invariant("ui_human_only_ref_matching")]
    satisfies = [ref.requirement("human_only_approval_gates")]
}

ael.Operation(ref.component("declarative_ui"), "sanitize_watchers") {
    title = "Normalize specs and strip watch actions"
    statement = "Clones declarative specs and patches, assigns vertical custom control sizes, and removes submit, exit, and send bindings from watchers."
    description = "Runs on initial session creation and every stream.patch touching elements or watch paths; leaves horizontal stack children flex so columns do not collapse to row heights."
    writes = [ref.component("declarative_ui").state("ui_session_state")]
    preserves = [ref.invariant("ui_strip_watch_human_actions")]
    satisfies = [ref.requirement("human_only_approval_gates")]
}

ael.Operation(ref.component("app_host"), "sync_workers") {
    title = "Sync custom app child workers"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Spawns or restarts a forked worker when revision changes and pushes incremental state, resize, and active updates."
    description = "Stages inline code or node_modules TypeScript entrypoints into a 0700/0600 scratch module under socketDir, forks app-worker with advanced IPC serialization, and handles ready, frame, state, submit, send, toast, copy, and error messages."
    writes = [ref.component("app_host").state("app_worker_state")]
    effects = ["io", "allocates"]
    satisfies = [ref.requirement("custom_tui_apps")]
}

ael.Operation(ref.component("app_host"), "reconcile_workers") {
    title = "Reconcile active app workers"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Pauses background app workers when tabs lose focus and stops workers belonging to closed app surfaces."
    description = "Sends active: false to inactive workers so timers stop consuming CPU while keeping their latest frame snapshot ready for instant tab switching."
    writes = [ref.component("app_host").state("app_worker_state")]
}

ael.Operation(ref.component("app_host"), "dispatch_input") {
    title = "Relay keyboard, mouse, and focus"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Forwards allowed keyboard events, SGR mouse interactions, and host focus slot changes to the running child worker."
    description = "Drops messages silently when a worker is stopping or disconnected."
    reads = [ref.component("app_host").state("app_worker_state")]
}

ael.Operation(ref.component("app_host"), "blit_frame") {
    title = "Blit worker cells into host frame"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Copies the worker's latest SerializedFrame cells into the allocated tab rectangle with O(1) style-index remapping."
    description = "Handles wide characters, grapheme clusters, packed styles, and optional cursor placement while clipping strictly to the destination rect."
    reads = [ref.component("app_host").state("app_worker_state")]
}

ael.Operation(ref.component("app_host"), "dispose_workers") {
    title = "Stop and clean up workers"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Sends dispose, removes temporary staged modules, and escalates unresponsive workers to SIGTERM and SIGKILL."
    description = "Uses 120ms SIGTERM and 350ms SIGKILL unref'd timers on graceful shutdown, or immediate SIGTERM during process exit cleanup."
    writes = [ref.component("app_host").state("app_worker_state")]
    effects = ["io"]
}

ael.Operation(ref.component("app_worker"), "worker_init") {
    title = "Initialize isolated app module"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Registers SDK resolve hooks, dynamically imports the target app module, constructs a headless tui app, and emits ready."
    description = "Supports default factory functions, default definition objects, and named view/keys exports while forwarding uncaught exceptions and rejections as error messages."
    effects = ["io"]
    satisfies = [ref.requirement("custom_tui_apps")]
}

ael.Operation(ref.component("app_worker"), "worker_emit_frame") {
    title = "Diff and emit serialized frames"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Compares current cell buffers, styles, focusables, cursor, and trap state against the last frame and sends changed snapshots."
    description = "Skips IPC sends on identical frames and transmits only newly appended style entries starting at styleOffset."
    effects = ["io"]
}

ael.Operation(ref.component("app_worker"), "worker_dispatch_input") {
    title = "Dispatch worker key and mouse events"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Translates host Key and Mouse messages into headless tui app inputs and SGR escape sequences."
    description = "Encodes modifiers, wheel scrolls, drags, and bracketed pastes before settling and emitting any resulting frame changes."
}

ael.Operation(ref.component("app_worker"), "worker_dispose") {
    title = "Dispose worker and exit process"
    interface = ref.interface("app_host_worker_protocol")
    statement = "Stops animation timers, invokes the optional module dispose hook, and terminates the child worker process cleanly."
    description = "Ignores errors thrown by the app's dispose hook so shutdown cannot hang."
}

# Flows

ael.Flow("shell_draw_and_key_flow") {
    title = "Shell draw and shortcut routing"
    statement = "Draws the active UI surface, routes Escape and workspace shortcuts safely, and gates agent automation steps."
    mode = "pipeline"
    trigger = ref.component("shell").operation("create_bypane_ui")
    steps = [
        ref.component("declarative_ui").operation("draw_ui_surface"),
        ref.component("shell").operation("route_shell_shortcuts"),
        ref.component("shell").operation("allow_agent_step"),
    ]
    preserves = [
        ref.invariant("shell_human_only_agent_gate"),
        ref.invariant("ui_live_modal_trap_tracking"),
    ]
    satisfies = [ref.requirement("companion_workspace"), ref.requirement("human_only_approval_gates")]
}

ael.Flow("app_fork_and_blit_flow") {
    title = "Custom app fork and frame relay"
    statement = "Forks an isolated child worker, initializes the app module, emits cell deltas, blits frames, and relays user input."
    mode = "pipeline"
    trigger = ref.component("app_host").operation("sync_workers")
    steps = [
        ref.component("app_host").operation("sync_workers"),
        ref.component("app_worker").operation("worker_init"),
        ref.component("app_worker").operation("worker_emit_frame"),
        ref.component("app_host").operation("blit_frame"),
        ref.component("app_host").operation("dispatch_input"),
    ]
    satisfies = [ref.requirement("custom_tui_apps")]
}

# Invariants

ael.Invariant("shell_human_only_agent_gate") {
    title = "Block agent submission of human gates"
    category = "security"
    scope = [ref.component("shell")]
    statement = "The shell blocks tui/agent from activating ask prompts, protected UI actions, notes, dialogs, or pending app gates."
    description = "allowAgentStep permits highlight/focus on ask-*, focus only on ui-submit-* and isHumanOnlyRef targets, denies note-* and dialog components, and rejects untargeted input whenever an ask, UI, or app gate is pending or focused on a protected ref."
    assumes = [ref.assumption("app_worker_not_os_sandbox")]
}

ael.Invariant("shell_reserved_app_shortcuts") {
    title = "Reserve workspace Ctrl shortcuts over apps"
    category = "safety"
    scope = [ref.component("shell")]
    statement = "The shell retains Ctrl+E, Alt+N, Ctrl+S, Ctrl+W, and non-trapped pending Escape instead of forwarding them to custom apps."
    description = "In drawAppSurface's forwardKey handler, reserved workspace shortcuts return false so the shell always handles notes, send, close, and cancellation regardless of app captureKeys."
}

ael.Invariant("shell_checklist_table_release_s") {
    title = "Keep s sending from checklists and tables"
    category = "safety"
    scope = [ref.component("shell")]
    statement = "Focused checklists and tables release workspace single-letter hotkeys including s so typeahead never swallows feedback send."
    description = "releaseWorkspaceHotkeys wraps the last focusable's keys handler to return false for CHECKLIST_RELEASED_KEYS and TABLE_RELEASED_KEYS (v0.7.1 commit dd7a12c)."
}

ael.Invariant("ui_human_only_ref_matching") {
    title = "Match direct and repeated protected refs"
    category = "security"
    scope = [ref.component("declarative_ui")]
    statement = "isHumanOnlyRef blocks exact protected element IDs, pending confirm accepts, and repeated suffixed refs without blocking unrelated prefix siblings."
    description = "Checks Object.hasOwn(spec.elements, ref) first, then checks repeated refs prefixed with key-, key:, key#, or key/ (commit f119419)."
}

ael.Invariant("ui_strip_watch_human_actions") {
    title = "Strip human actions from UI watchers"
    category = "security"
    scope = [ref.component("declarative_ui")]
    statement = "Spec and patch normalization removes submit, exit, and send from watch bindings while syncing suppresses automated delivery."
    description = "sanitizeWatch and stripHumanActions drop human-only actions on initial load and stream.patch updates, and UiSessionManager.syncing suppresses submit/send/exit side effects during agent updates (commit 167e8fe)."
}

ael.Invariant("ui_per_tab_widget_serials") {
    title = "Isolate per-tab widget instance serials"
    category = "safety"
    scope = [ref.component("declarative_ui")]
    statement = "Each declarative UI tab receives a unique frame serial so uncontrolled widget drafts never bleed across tabs."
    description = "createManaged allocates nextUiFrameSerial++ starting at 1_000_000 and drawUiSurface injects it via createSubRectFrame (commit 8f6793e)."
}

ael.Invariant("ui_live_modal_trap_tracking") {
    title = "Track live rendered dialog traps"
    category = "safety"
    scope = [ref.component("declarative_ui")]
    statement = "hasOpenModal reflects traps actually rendered on the latest frame so dismissed dialogs immediately restore Escape routing."
    description = "drawUiSurface records frame.traps.length > trapsBefore via recordRenderedModal after renderSession, overriding static spec dialog lookups (commit bec89d1)."
}

# Decisions, Tradeoffs, Assumptions

ael.Decision("ui_per_tab_serial_proxy") {
    title = "Override frame serial via Proxy"
    statement = "drawUiSurface wraps the host Frame in a Proxy supplying per-tab rect and serial instead of mutating global frame state."
    rationale = "Prevents uncontrolled @json-render/tui widget state from colliding across tabs while keeping the renderer confined strictly to the tab body rect (commit 8f6793e)."
    motivated_by = [ref.requirement("declarative_generative_ui")]
    governs = [ref.component("declarative_ui")]
}

ael.Decision("shell_reserved_chrome_shortcuts") {
    title = "Reserve chrome shortcuts ahead of apps"
    statement = "The shell intercepts Ctrl+E, Alt+N, Ctrl+S, Ctrl+W, and untrapped pending Escape before forwarding keys to custom app workers."
    rationale = "Custom apps may set captureKeys for single-letter bindings, so keeping Ctrl chrome chords reserved guarantees users can always leave notes, send feedback, cancel gates, or close tabs."
    motivated_by = [ref.requirement("companion_workspace"), ref.requirement("custom_tui_apps")]
    governs = [ref.component("shell")]
}

ael.Tradeoff("ui_safety_vs_app_power") {
    title = "Declarative safety versus custom app power"
    statement = "Declarative UIs trade arbitrary rendering freedom for enforceable human-only gates, while custom apps trade gate isolation for full tui-sdk capability."
    rationale = "Agents need both safe approval/tuning forms that cannot self-submit and expressive bespoke TUIs when a JSON spec is insufficient."
    via = [ref.component("declarative_ui"), ref.component("app_host"), ref.component("app_worker")]
    sides = [
        ael.TradeoffSide {
            item = ref.requirement("human_only_approval_gates")
            direction = "improves"
            explanation = "Declarative UI specs strip watcher submissions and expose protected refs that allowAgentStep can reliably block."
        },
        ael.TradeoffSide {
            item = ref.requirement("custom_tui_apps")
            direction = "degrades"
            explanation = "Restricting surfaces to JSON specs prevents arbitrary animation loops, custom layouts, and direct tui-sdk rendering."
        },
    ]
    assumes = [ref.assumption("app_worker_not_os_sandbox")]
}

ael.Assumption("app_worker_not_os_sandbox") {
    title = "Process separation is not a sandbox"
    statement = "Custom app worker modules execute as trusted user code with full host privileges rather than inside an OS sandbox."
    description = "app-host.ts forks a Node child inheriting process.env, and app-worker.ts imports the supplied module with normal Node resolution outside SDK aliases."
    if_broken = "Untrusted custom app code could access the user's filesystem/network or invoke ctx.submit() and ctx.send() directly without any human input event."
}

# Implementation bindings (code anchors and verifiers)

impl.Bind(ref.interface("app_host_worker_protocol")) {
    code = [
        impl.symbol("HostToWorkerMsg", file="src/app-protocol.ts"),
        impl.symbol("WorkerToHostMsg", file="src/app-protocol.ts"),
        impl.symbol("SerializedFrame", file="src/app-protocol.ts"),
        impl.symbol("BypaneAppContext", file="src/app-protocol.ts"),
        impl.symbol("BypaneAppDefinition", file="src/app-protocol.ts"),
    ]
}

impl.Bind(ref.interface("ui_json_render_catalog")) {
    code = [
        impl.symbol("bypaneComponentRegistry", file="src/ui-surface.ts"),
        impl.symbol("Slider", file="src/primitives.ts"),
        impl.symbol("Toggle", file="src/primitives.ts"),
        impl.symbol("Segmented", file="src/primitives.ts"),
        impl.symbol("Timeline", file="src/primitives.ts"),
    ]
}

impl.Bind(ref.interface("shell_agent_step_gate")) {
    code = [
        impl.symbol("BypaneUiController", file="src/ui.ts"),
        impl.symbol("createBypaneUi", file="src/ui.ts"),
    ]
}

impl.Bind(ref.component("declarative_ui").state("ui_session_state")) {
    code = [
        impl.symbol("UiSessionManager", file="src/ui-surface.ts"),
        impl.symbol("UiSessionManager::sessions", file="src/ui-surface.ts"),
        impl.symbol("nextUiFrameSerial", file="src/ui-surface.ts"),
    ]
}

impl.Bind(ref.component("app_host").state("app_worker_state")) {
    code = [
        impl.symbol("AppHostManager", file="src/app-host.ts"),
        impl.symbol("AppHostManager::apps", file="src/app-host.ts"),
    ]
}

impl.Bind(ref.component("shell").operation("create_bypane_ui")) {
    code = [impl.symbol("createBypaneUi", file="src/ui.ts")]
}

impl.Bind(ref.component("shell").operation("allow_agent_step")) {
    code = [impl.symbol("createBypaneUi", file="src/ui.ts", purpose="Defines nested allowAgentStep policy closure.")]
}

impl.Bind(ref.component("shell").operation("route_shell_shortcuts")) {
    code = [impl.symbol("createBypaneUi", file="src/ui.ts", purpose="Defines nested keys handler, releaseWorkspaceHotkeys, and drawAppSurface forwardKey.")]
}

impl.Bind(ref.component("shell").operation("selection_extract")) {
    code = [
        impl.symbol("extractSelectionText", file="src/selection.ts"),
        impl.symbol("normalizeSelection", file="src/selection.ts"),
        impl.symbol("paintSelectionHighlight", file="src/selection.ts"),
    ]
}

impl.Bind(ref.component("declarative_ui").operation("draw_ui_surface")) {
    code = [
        impl.symbol("drawUiSurface", file="src/ui-surface.ts"),
        impl.symbol("createSubRectFrame", file="src/ui-surface.ts"),
        impl.symbol("UiSessionManager::recordRenderedModal", file="src/ui-surface.ts"),
    ]
}

impl.Bind(ref.component("declarative_ui").operation("is_human_only_ref")) {
    code = [
        impl.symbol("UiSessionManager::isHumanOnlyRef", file="src/ui-surface.ts"),
        impl.symbol("bindingHasHumanAction", file="src/ui-surface.ts"),
    ]
}

impl.Bind(ref.component("declarative_ui").operation("sanitize_watchers")) {
    code = [
        impl.symbol("normalizeSpecForBypane", file="src/ui-surface.ts"),
        impl.symbol("normalizePatchForBypane", file="src/ui-surface.ts"),
        impl.symbol("sanitizeWatch", file="src/ui-surface.ts"),
        impl.symbol("stripHumanActions", file="src/ui-surface.ts"),
    ]
}

impl.Bind(ref.component("app_host").operation("sync_workers")) {
    code = [
        impl.symbol("AppHostManager::sync", file="src/app-host.ts"),
        impl.symbol("AppHostManager::startWorker", file="src/app-host.ts"),
        impl.symbol("AppHostManager::handleWorkerMessage", file="src/app-host.ts"),
    ]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
        impl.symbol("tier_2_app_isolates_syntax_runtime_errors_hot_reloads_cleanly_and_supports_blocking_mcp_bypane_app", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_host").operation("reconcile_workers")) {
    code = [impl.symbol("AppHostManager::reconcile", file="src/app-host.ts")]
}

impl.Bind(ref.component("app_host").operation("dispatch_input")) {
    code = [
        impl.symbol("AppHostManager::sendKey", file="src/app-host.ts"),
        impl.symbol("AppHostManager::sendMouse", file="src/app-host.ts"),
        impl.symbol("AppHostManager::sendFocus", file="src/app-host.ts"),
    ]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_host").operation("blit_frame")) {
    code = [impl.symbol("AppHostManager::blit", file="src/app-host.ts")]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_host").operation("dispose_workers")) {
    code = [
        impl.symbol("AppHostManager::stop", file="src/app-host.ts"),
        impl.symbol("AppHostManager::disposeAll", file="src/app-host.ts"),
    ]
}

impl.Bind(ref.component("app_worker").operation("worker_init")) {
    code = [impl.symbol("handleInit", file="src/app-worker.ts")]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
        impl.symbol("tier_2_app_isolates_syntax_runtime_errors_hot_reloads_cleanly_and_supports_blocking_mcp_bypane_app", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_worker").operation("worker_emit_frame")) {
    code = [impl.symbol("emitFrame", file="src/app-worker.ts")]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_worker").operation("worker_dispatch_input")) {
    code = [
        impl.symbol("dispatchKey", file="src/app-worker.ts"),
        impl.symbol("encodeSgrMouse", file="src/app-worker.ts"),
    ]
    verified_by = [
        impl.symbol("tier_2_app_runs_external_spring_studio_ts_worker_with_tui_bypane_primitives_live_state_streaming_notes_and_submit", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.component("app_worker").operation("worker_dispose")) {
    code = [impl.symbol("handleDispose", file="src/app-worker.ts")]
}

impl.Bind(ref.invariant("shell_human_only_agent_gate")) {
    verified_by = [
        impl.symbol("ask_surface_enforces_human_only_submission_against_tui_agent_while_allowing_real_human_submit", file="test/bypane.test.ts"),
        impl.symbol("generative_ui_rollout_tuner_renders_json_render_tui_custom_controls_syncs_live_state_and_enforces_human_only_submit", file="test/bypane.test.ts"),
        impl.symbol("pr_1_audit_regressions_prefix_refs_preservestate_state_only_updates_send_exit_lifecycle_and_bypane_present_validation", file="test/bypane.test.ts"),
        impl.symbol("tier_2_app_isolates_syntax_runtime_errors_hot_reloads_cleanly_and_supports_blocking_mcp_bypane_app", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("shell_reserved_app_shortcuts")) {
    unverified = [
        impl.Gap {
            reason = "No automated test directly presses Ctrl+E, Ctrl+S, or Ctrl+W while a captureKeys custom app holds focus."
        }
    ]
}

impl.Bind(ref.invariant("shell_checklist_table_release_s")) {
    verified_by = [
        impl.symbol("quoted_notes_on_markdown_omit_the_checklist_and_s_sends_even_when_a_checklist_with_s_items_has_focus", file="test/bypane.test.ts"),
    ]
    unverified = [
        impl.Gap {
            reason = "Table-focused 's' release (TABLE_RELEASED_KEYS) is not separately asserted in test/bypane.test.ts."
        }
    ]
}

impl.Bind(ref.invariant("ui_human_only_ref_matching")) {
    verified_by = [
        impl.symbol("pr_1_audit_regressions_prefix_refs_preservestate_state_only_updates_send_exit_lifecycle_and_bypane_present_validation", file="test/bypane.test.ts"),
    ]
    unverified = [
        impl.Gap {
            reason = "Repeated hyphen/colon/hash/slash-suffixed protected refs (commit f119419) are not directly asserted in test/bypane.test.ts."
        }
    ]
}

impl.Bind(ref.invariant("ui_strip_watch_human_actions")) {
    verified_by = [
        impl.symbol("pr_1_audit_regressions_prefix_refs_preservestate_state_only_updates_send_exit_lifecycle_and_bypane_present_validation", file="test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("ui_per_tab_widget_serials")) {
    unverified = [
        impl.Gap {
            reason = "No automated test renders two concurrent declarative UI tabs with uncontrolled drafts to assert serial isolation."
        }
    ]
}

impl.Bind(ref.invariant("ui_live_modal_trap_tracking")) {
    verified_by = [
        impl.symbol("json_render_tui_standard_widgets_confirm_dialogs_custom_actions_send_toast_exit_and_live_patches_statepatch", file="test/bypane.test.ts"),
    ]
    unverified = [
        impl.Gap {
            reason = "test/bypane.test.ts asserts Escape dismisses an open confirm dialog, but does not press Escape a second time after dismissal to verify pending surface cancellation is restored."
        }
    ]
}

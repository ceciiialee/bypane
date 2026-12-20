import ael
import ael.impl
import ael.ref

# Interfaces

ael.Interface("contracts_surface_union") {
    title = "Discriminated surface and input unions"
    mechanism = "format"
    statement = "Defines discriminated unions for eleven surface kinds and their presentation inputs across workspace, CLI, MCP, and shell."
    description = "Covers markdown, file, diff, image, table, chart, log, ask, ui, app, and activity surfaces plus shared SurfaceOrigin, SurfaceNote, TextSelection, AskAnswer, and UiSubmission types."
    compatibility = "in-repo TypeScript module; additive surface variants update exhaustiveness switches"
}

ael.Interface("ws_presentation_receipt") {
    title = "Compact presentation receipt contract"
    mechanism = "api"
    statement = "Returns bounded metadata receipts for presented surfaces instead of echoing full document, file, diff, or pixel bodies."
    description = "WorkspaceStore.serializeReceipt reports ids, kinds, titles, counts, line totals, and active status while serializeState preserves full surface content for explicit inspection."
    preserves = [ref.invariant("ws_note_dedup_and_delivery")]
}

# Measures

ael.Measure("ws_max_log_lines") {
    title = "Maximum retained log lines"
    statement = "Bounds the number of in-memory log lines retained per LogSurface tab."
    description = "Defined by MAX_LOG_LINES = 5000 in src/state.ts and enforced by capLogLines and WorkspaceStore.appendLog."
    scope = [ref.component("workspace")]
    unit = "lines"
}

# Invariants

ael.Invariant("waiter_settlement_isolation") {
    title = "Blocking waiter settlement isolation"
    category = "safety"
    statement = "Each blocking ask, ui, or app submission settles only the active matching waiter requestId and supersedes prior waiters."
    description = "WorkspaceStore stores at most one active waiter per surface ID across askWaiters, uiWaiters, and appWaiters, cancelling the replaced waiter with reason superseded before registering a new requestId. Non-blocking UI or app updates leave active waiters alive."
    scope = [ref.component("workspace")]
}

ael.Invariant("ws_ui_state_deep_clone") {
    title = "Deep-clone UI state on build and submit"
    category = "safety"
    statement = "buildUi and submitUi deep-clone reactive UI state so subsequent patches cannot alias submitted snapshots."
    description = "Introduced in commit 52bc247 using structuredClone in WorkspaceStore.buildUi before applying setByPath patches and in WorkspaceStore.submitUi when recording UiSubmission.state."
    scope = [ref.component("workspace")]
}

ael.Invariant("ws_log_history_bound") {
    title = "Bounded log surface history"
    category = "budget"
    statement = "LogSurface retains at most 5000 most-recent lines per tab across present and appendLog calls."
    description = "capLogLines slices incoming arrays in buildLog, and appendLog splices older entries from the head when lines.length exceeds MAX_LOG_LINES."
    scope = [ref.component("workspace")]
    bounds = [
        ael.Bound {
            measure = ref.measure("ws_max_log_lines")
            op = "<="
            limit = 5000
        },
    ]
}

ael.Invariant("diff_safe_git_base_and_validation") {
    title = "Safe git diff base and parser"
    category = "security"
    statement = "Git diff rejects option-like base arguments other than --cached and passes revisions safely without shell interpolation."
    description = "computeGitDiff invokes git via execFileSync argument arrays, rejects base strings starting with '-' unless equal to --cached, and passes target paths after '--'. parseUnifiedDiff handles raw multi-file diffs, tab timestamps, /dev/null files, and no-newline markers (PR #3, commit 9272b54)."
    scope = [ref.component("codecs")]
}

ael.Invariant("checklist_refresh_preservation") {
    title = "Preserve human checklist edits on refresh"
    category = "consistency"
    statement = "Markdown refreshes preserve unambiguous human checklist edits, ignore duplicate labels, and clear overrides on resetChecklist."
    description = "WorkspaceStore tracks humanChecklistEdits keyed by unique item label, skips labels appearing more than once, omits untouched checklists when sending quoted notes, and clears dirty state after send."
    scope = [ref.component("workspace")]
}

ael.Invariant("ws_note_dedup_and_delivery") {
    title = "Note deduplication and delivery flags"
    category = "consistency"
    statement = "Feedback formatting omits previously sent notes by default and sets delivered true only when a live waiter receives submission."
    description = "formatFeedbackSummary filters notes with sentAt === undefined unless includeAllNotes or singleNote is set. submitAsk, submitUi, and submitApp mark delivered based on whether an active waiter entry exists at settlement time."
    scope = [ref.component("workspace")]
}

ael.Invariant("png_pure_ts_decode_safety") {
    title = "Pure TypeScript PNG decode bounds"
    category = "safety"
    statement = "PNG decoding validates signatures, chunk bounds, and supported formats while downsampling decoded output to at most 640 pixels."
    description = "decodePng rejects files smaller than 33 bytes, invalid PNG signatures, truncated chunks, unsupported compression/filter/interlace/bitDepth/colorType, and undersized decompressed buffers before nearest-neighbor downsampling above maxDim = 640."
    scope = [ref.component("codecs")]
}

# States

ael.State(ref.component("workspace"), "ws_store_tabs") {
    title = "In-memory workspace tab store"
    form = "store"
    persistence = "memory"
    access = "shared_read"
    concurrency = "single_owner"
    statement = "Holds ordered session surfaces, active focus, notes, auto-title tracking, and human checklist overrides for one live workspace."
    description = "WorkspaceStore stores surfaces in an ordered array inside the running TUI process with listeners notified on mutations. State is non-durable and lost when the TUI process exits."
    preserves = [
        ref.invariant("ws_ui_state_deep_clone"),
        ref.invariant("ws_log_history_bound"),
        ref.invariant("checklist_refresh_preservation"),
        ref.invariant("ws_note_dedup_and_delivery"),
    ]
}

ael.State(ref.component("workspace"), "waiter_lifecycle") {
    title = "Blocking waiter lifecycle maps"
    form = "model"
    persistence = "memory"
    access = "owner_only"
    concurrency = "single_owner"
    statement = "Tracks pending blocking ask, ui, and app waiters and settles each entry exactly once on response or abort."
    description = "askWaiters, uiWaiters, and appWaiters map surface IDs to a single Waiter carrying requestId, resolver, optional timer, and abort-listener cleanup."
    phases = ["pending", "submitted", "cancelled", "timeout", "disconnected"]
    transitions = [
        ael.Transition {
            from = "pending"
            to = "submitted"
            via = [ref.component("workspace").operation("ws_wait_and_settle")]
            condition = "Human submits ask, ui, or app while the waiter is registered"
        },
        ael.Transition {
            from = "pending"
            to = "cancelled"
            via = [
                ref.component("workspace").operation("ws_wait_and_settle"),
                ref.component("workspace").operation("ws_present"),
                ref.component("workspace").operation("ws_close"),
            ]
            condition = "Human cancels, a replacement present/wait supersedes, or the tab closes"
        },
        ael.Transition {
            from = "pending"
            to = "timeout"
            via = [ref.component("workspace").operation("ws_wait_and_settle")]
            condition = "Configured waiter timer expires before settlement"
        },
        ael.Transition {
            from = "pending"
            to = "disconnected"
            via = [ref.component("workspace").operation("ws_wait_and_settle")]
            condition = "Caller AbortSignal fires before settlement"
        },
    ]
    preserves = [ref.invariant("waiter_settlement_isolation")]
}

# Operations

ael.Operation(ref.component("workspace"), "ws_present") {
    title = "Present or update a surface"
    reads = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    writes = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    statement = "Creates or replaces a surface tab, preserves compatible notes and checklist edits, supersedes replaced waiters, and updates focus."
    description = "Dispatches across eleven surface builders, disambiguates duplicate auto-titled file tabs, marks non-focused updates unread, and notifies subscribers."
    preserves = [
        ref.invariant("ws_ui_state_deep_clone"),
        ref.invariant("checklist_refresh_preservation"),
        ref.invariant("waiter_settlement_isolation"),
    ]
}

ael.Operation(ref.component("workspace"), "ws_focus") {
    title = "Focus a workspace tab"
    reads = [ref.component("workspace").state("ws_store_tabs")]
    writes = [ref.component("workspace").state("ws_store_tabs")]
    statement = "Selects an existing surface as active, clears its unread marker, and notifies subscribed shell listeners."
    description = "Returns false when the target surface ID does not exist in WorkspaceStore.surfaces."
}

ael.Operation(ref.component("workspace"), "ws_close") {
    title = "Close a workspace tab"
    reads = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    writes = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    statement = "Removes a surface tab, cancels any active blocking waiters with reason closed, and moves focus to a neighbor."
    description = "Deletes autoTitledFiles and humanChecklistEdits entries for the removed tab and refreshes remaining auto-titled file tab names."
    preserves = [ref.invariant("waiter_settlement_isolation")]
}

ael.Operation(ref.component("workspace"), "ws_wait_and_settle") {
    title = "Await and settle human decisions"
    reads = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    writes = [ref.component("workspace").state("ws_store_tabs"), ref.component("workspace").state("waiter_lifecycle")]
    statement = "Registers a blocking waiter tied to a requestId and resolves it on human submit, cancel, timeout, or disconnect."
    description = "Covers waitForAsk/submitAsk/cancelAsk, waitForUi/submitUi/cancelUi, and waitForApp/submitApp/cancelApp. Marks callerLost when timeout or AbortSignal disconnects before human input, so later submits save locally with delivered false."
    effects = ["blocking"]
    preserves = [
        ref.invariant("waiter_settlement_isolation"),
        ref.invariant("ws_ui_state_deep_clone"),
        ref.invariant("ws_note_dedup_and_delivery"),
    ]
}

ael.Operation(ref.component("workspace"), "ws_append_log") {
    title = "Append streaming log lines"
    reads = [ref.component("workspace").state("ws_store_tabs")]
    writes = [ref.component("workspace").state("ws_store_tabs")]
    statement = "Appends incoming lines to an existing LogSurface while trimming older entries past the 5000-line history cap."
    description = "Marks the tab unread when backgrounded, refreshes updatedAt, and notifies subscribers."
    preserves = [ref.invariant("ws_log_history_bound")]
}

ael.Operation(ref.component("workspace"), "ws_serialize_surface") {
    title = "Serialize surface receipt or snapshot"
    interface = ref.interface("ws_presentation_receipt")
    reads = [ref.component("workspace").state("ws_store_tabs")]
    statement = "Produces either compact presentation receipts for agent responses or full serialized surface snapshots for state inspection."
    description = "serializeReceipt omits large bodies (markdown text, diff lines, RGBA pixels, inline app code); serializeSurface omits derived diff lines, raw RGBA bytes, and raw inline app code while keeping structured fields."
    preserves = [ref.invariant("ws_note_dedup_and_delivery")]
}

ael.Operation(ref.component("codecs"), "codec_parse_unified_diff") {
    title = "Parse unified diff text"
    statement = "Parses git or raw unified diff output into line-numbered DiffLine entries, file lists, and add/remove totals."
    description = "Tracks hunk remaining counts so body lines starting with --- or +++ stay inside hunks instead of resetting file headers."
    preserves = [ref.invariant("diff_safe_git_base_and_validation")]
}

ael.Operation(ref.component("codecs"), "codec_compute_git_diff") {
    title = "Compute repository git diff"
    statement = "Executes git diff for a validated revision base and optional path, falling back for unborn HEAD and untracked files."
    description = "Uses execFileSync with argument arrays and a 4000ms timeout, rejects option-like base values other than --cached, and synthesizes unified diffs for untracked text files up to 512 KB."
    effects = ["io", "blocking"]
    preserves = [ref.invariant("diff_safe_git_base_and_validation")]
}

ael.Operation(ref.component("codecs"), "codec_decode_png") {
    title = "Decode PNG buffer to RGBA"
    statement = "Decodes non-interlaced 8-bit or 16-bit PNG buffers into downsampled RGBA pixel bytes in pure TypeScript."
    description = "Supports grayscale, RGB, indexed PLTE with tRNS, grayscale+alpha, and RGBA color types using node:zlib inflateSync and standard PNG scanline filters."
    preserves = [ref.invariant("png_pure_ts_decode_safety")]
}

# Flows

ael.Flow("waiter_blocking_human_wait") {
    title = "Blocking human decision wait"
    statement = "Registers a blocking waiter tied to a caller requestId and resolves it only after human submission, cancellation, or abort."
    mode = "pipeline"
    trigger = ref.component("workspace").operation("ws_wait_and_settle")
    steps = [
        ref.component("workspace").operation("ws_present"),
        ael.Step(ref.component("workspace").operation("ws_wait_and_settle")) {
            action = "Register waiter under activeRequestId with optional timeout timer and AbortSignal listener"
        },
        "Human submits or cancels inside the live TUI, clearing timers and listeners before resolving delivered: true",
    ]
    effects = ["blocking"]
    preserves = [ref.invariant("waiter_settlement_isolation")]
    satisfies = [ref.requirement("human_only_approval_gates")]
}

ael.Flow("waiter_caller_lost_local_save") {
    title = "Caller-lost local submission recovery"
    statement = "Marks abandoned waiters as caller-lost and saves later human submissions locally with delivered false instead of silently dropping them."
    mode = "recovery"
    recovers = [ref.component("workspace").state("ws_store_tabs")]
    trigger = ref.component("workspace").operation("ws_wait_and_settle")
    steps = [
        "Timeout timer or caller AbortSignal removes the waiter, sets callerLost and callerLostReason, and notifies the shell",
        ael.Step(ref.component("workspace").operation("ws_wait_and_settle")) {
            action = "Subsequent human submit stores answer or submission locally with delivered: false and prompts manual send or copy"
        },
    ]
    preserves = [ref.invariant("ws_note_dedup_and_delivery")]
}

# Decisions

ael.Decision("ws_ephemeral_memory_store") {
    title = "Keep workspace state ephemeral in memory"
    statement = "WorkspaceStore keeps tabs, notes, checklists, and waiter maps in process memory with no database persistence."
    rationale = "Session workspaces are short-lived companion views beside a live coding agent, so avoiding a database keeps startup instant and matches local_only_no_backend."
    motivated_by = [ref.constraint("local_only_no_backend"), ref.decision("single_workspace_over_unix_socket")]
    governs = [ref.component("workspace").state("ws_store_tabs")]
}

ael.Decision("ws_compact_present_receipt") {
    title = "Return compact receipts on present"
    statement = "Present operations return compact summary receipts rather than echoing full surface content back to agent callers."
    rationale = "Echoing whole files, README documents, diffs, or images wastes caller context tokens; full state remains available on explicit get_state/bypane_state calls."
    motivated_by = [ref.requirement("stateless_cli_and_mcp")]
    governs = [ref.interface("ws_presentation_receipt"), ref.component("workspace").operation("ws_serialize_surface")]
}

ael.Decision("ws_deep_clone_ui_state") {
    title = "Deep-clone UI state via structuredClone"
    statement = "WorkspaceStore deep-clones declarative UI state in buildUi and submitUi instead of spreading only top-level keys."
    rationale = "Fixed nested patch aliasing in commit 52bc247 where setByPath mutations could bleed into previously recorded submission snapshots or caller references."
    motivated_by = [ref.invariant("ws_ui_state_deep_clone")]
    assumes = [ref.assumption("ws_app_shallow_state_copy")]
    governs = [ref.component("workspace").operation("ws_present"), ref.component("workspace").operation("ws_wait_and_settle")]
}

# Assumptions

ael.Assumption("ws_app_shallow_state_copy") {
    title = "Custom app state is JSON-cloned across IPC"
    statement = "setAppState and submitApp shallow-copy only top-level keys assuming worker state arrives already cloned across process IPC."
    description = "Unlike buildUi/submitUi which use structuredClone, setAppState and submitApp spread { ...nextState } and { ...s.state }."
    if_broken = "If an in-process caller passes nested mutable objects into setAppState or submitApp, later mutations could alias stored AppSurface.state or UiSubmission.state snapshots."
}

ael.Assumption("contracts_type_only_activity_import") {
    title = "contracts imports activity types only"
    statement = "src/types.ts imports ActivityEvent and ActivityViewMode with import type so contracts stays runtime-independent of activity."
    description = "TypeScript erases type-only imports at runtime, keeping contracts free of circular runtime dependencies with activity."
    if_broken = "Converting the import to a value import would introduce a runtime cycle between contracts and activity."
}

# Implementation bindings

impl.Bind(ref.interface("contracts_surface_union")) {
    code = [
        impl.symbol("Surface"),
        impl.symbol("PresentInput"),
        impl.symbol("SurfaceKind"),
        impl.symbol("AskAnswer"),
        impl.symbol("UiSubmission"),
    ]
}

impl.Bind(ref.interface("ws_presentation_receipt")) {
    code = [
        impl.symbol("WorkspaceStore::serializeReceipt", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").state("ws_store_tabs")) {
    code = [
        impl.symbol("WorkspaceStore"),
        impl.symbol("WorkspaceStore::surfaces", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::activeId", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::humanChecklistEdits", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").state("waiter_lifecycle")) {
    code = [
        impl.symbol("WorkspaceStore::askWaiters", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::uiWaiters", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::appWaiters", file = "src/state.ts"),
        impl.symbol("AskWaiter"),
        impl.symbol("UiWaiter"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_present")) {
    code = [
        impl.symbol("WorkspaceStore::present", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::buildUi", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::buildMarkdown", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::buildLog", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_focus")) {
    code = [
        impl.symbol("WorkspaceStore::focus", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_close")) {
    code = [
        impl.symbol("WorkspaceStore::close", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_wait_and_settle")) {
    code = [
        impl.symbol("WorkspaceStore::waitForAsk", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::submitAsk", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::cancelAsk", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::waitForUi", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::submitUi", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::cancelUi", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::waitForApp", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::submitApp", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::cancelApp", file = "src/state.ts"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_append_log")) {
    code = [
        impl.symbol("WorkspaceStore::appendLog", file = "src/state.ts"),
        impl.symbol("capLogLines"),
        impl.symbol("MAX_LOG_LINES"),
    ]
}

impl.Bind(ref.component("workspace").operation("ws_serialize_surface")) {
    code = [
        impl.symbol("WorkspaceStore::serializeSurface", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::serializeReceipt", file = "src/state.ts"),
        impl.symbol("WorkspaceStore::serializeState", file = "src/state.ts"),
        impl.symbol("formatFeedbackSummary"),
    ]
}

impl.Bind(ref.component("codecs").operation("codec_parse_unified_diff")) {
    code = [
        impl.symbol("parseUnifiedDiff"),
    ]
}

impl.Bind(ref.component("codecs").operation("codec_compute_git_diff")) {
    code = [
        impl.symbol("computeGitDiff"),
        impl.symbol("runGit"),
        impl.symbol("syntheticNewFileDiff"),
    ]
}

impl.Bind(ref.component("codecs").operation("codec_decode_png")) {
    code = [
        impl.symbol("decodePng"),
        impl.symbol("isPngBuffer"),
    ]
}

# Verifier bindings

impl.Bind(ref.measure("ws_max_log_lines")) {
    verified_by = [
        impl.symbol("test::bypane.test::cli_log_streaming_flushes_first_line_before_eof_flushes_final_partial_line_and_caps_retained_log_history", file = "test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("waiter_settlement_isolation")) {
    verified_by = [
        impl.symbol("test::bypane.test::concurrent_blocking_ask_ui_waits_tie_each_submission_to_its_own_requestid_and_allow_live_non_blocking_state_updates", file = "test/bypane.test.ts"),
        impl.symbol("test::bypane.test::blocking_ui_wait_honors_deadlines_beyond_5s_handles_short_timeouts_cleans_up_disconnected_callers_and_distinguishes_saved_locally_from_delivered", file = "test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("ws_ui_state_deep_clone")) {
    unverified = [
        impl.Gap {reason = "No automated test currently mutates nested objects inside UI state across buildUi/submitUi to assert deep-clone isolation against aliasing."},
    ]
}

impl.Bind(ref.invariant("ws_log_history_bound")) {
    verified_by = [
        impl.symbol("test::bypane.test::cli_log_streaming_flushes_first_line_before_eof_flushes_final_partial_line_and_caps_retained_log_history", file = "test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("diff_safe_git_base_and_validation")) {
    verified_by = [
        impl.symbol("test::upstream-regressions.test::diff_base_values_are_passed_to_git_as_revisions_never_as_options_and_never_write_output_files", file = "test/upstream-regressions.test.ts"),
        impl.symbol("test::upstream-regressions.test::diff_base_staged_and_cached_compare_the_index_against_the_file_without_touching_worktree_edits", file = "test/upstream-regressions.test.ts"),
        impl.symbol("test::upstream-regressions.test::diff_without_base_falls_back_to_the_working_tree_on_an_unborn_head", file = "test/upstream-regressions.test.ts"),
        impl.symbol("test::upstream-regressions.test::raw_multi_file_unified_diff_reports_every_file_every_hunk_line_and_correct_totals", file = "test/upstream-regressions.test.ts"),
    ]
}

impl.Bind(ref.invariant("checklist_refresh_preservation")) {
    verified_by = [
        impl.symbol("test::bypane.test::markdown_refresh_preserves_unambiguous_human_checklist_edits_ignores_duplicate_labels_and_supports_resetchecklist", file = "test/bypane.test.ts"),
        impl.symbol("test::bypane.test::quoted_notes_on_markdown_omit_the_checklist_and_s_sends_even_when_a_checklist_with_s_items_has_focus", file = "test/bypane.test.ts"),
        impl.symbol("test::upstream-regressions.test::checklist_toggle_is_sent_with_a_queued_note_after_the_markdown_is_republished", file = "test/upstream-regressions.test.ts"),
        impl.symbol("test::upstream-regressions.test::checklist_already_sent_does_not_reappear_alongside_a_new_note_after_refresh", file = "test/upstream-regressions.test.ts"),
        impl.symbol("test::upstream-regressions.test::resetchecklist_clears_a_preserved_human_checklist_edit_before_the_next_send", file = "test/upstream-regressions.test.ts"),
    ]
}

impl.Bind(ref.invariant("ws_note_dedup_and_delivery")) {
    verified_by = [
        impl.symbol("test::bypane.test::notes_capture_state_scope_send_only_the_new_note_on_enter_and_keep_per_note_scope_in_full_summary", file = "test/bypane.test.ts"),
        impl.symbol("test::bypane.test::non_blocking_ui_submit_button_immediately_pushes_state_action_without_needing_s_or_duplicating_sent_notes", file = "test/bypane.test.ts"),
        impl.symbol("test::bypane.test::blocking_ui_wait_honors_deadlines_beyond_5s_handles_short_timeouts_cleans_up_disconnected_callers_and_distinguishes_saved_locally_from_delivered", file = "test/bypane.test.ts"),
        impl.symbol("test::bypane.test::mcp_present_returns_compact_receipt_1_kb_for_readme_while_bypane_state_preserves_full_content_and_diagnostics_detect_stale_origin_session_overrides", file = "test/bypane.test.ts"),
    ]
}

impl.Bind(ref.invariant("png_pure_ts_decode_safety")) {
    verified_by = [
        impl.symbol("test::bypane.test::png_pure_ts_decoder_roundtrips_generated_demo_png_and_renders_via_kitty_and_half_blocks", file = "test/bypane.test.ts"),
    ]
    unverified = [
        impl.Gap {reason = "Malformed, truncated, interlaced, and oversized (>640px) PNG error/downsampling paths do not have dedicated unit tests."},
    ]
}

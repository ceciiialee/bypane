import ael
import ael.impl
import ael.ref

# Activity component state

ael.State(ref.component("activity"), "disk_spool") {
    title = "Per-session activity JSONL spool"
    statement = "The activity spool persists session events as newline-delimited JSON before optional live socket delivery or pane auto-docking."
    description = "Stored in socketDir() under <safe-session>.activity.jsonl with 0600 file creation mode alongside a <safe-session>.activity.opened marker created via exclusive wx flag. Byte-size compaction trims retained events to 75% of MAX_SPOOL_EVENTS (1125) when exceeding MAX_SPOOL_BYTES (1,500,000)."
    form = "log"
    persistence = "disk"
    access = "owner_only"
    concurrency = "append_only"
    preserves = [
        ref.invariant("activity_spool_mode_0600"),
        ref.invariant("activity_spool_bounded_cap"),
        ref.invariant("activity_dismissed_stays_closed"),
    ]
}

ael.State(ref.component("activity"), "folded_rail") {
    title = "Folded activity rail model"
    statement = "The folded rail model aggregates raw spool events into phases, coalesced file edits, branch lanes, and file summaries."
    description = "Derived deterministically in memory from ActivitySurface.events via normalizeActivityEvents and aggregateActivity for Milestones, Files, and All view modes without mutating the underlying spool."
    form = "model"
    persistence = "memory"
    access = "owner_only"
    derived_from = ref.component("activity").state("disk_spool")
    preserves = [
        ref.invariant("activity_hook_dedup_and_pair"),
    ]
}

# Activity boundary operations

ael.Operation(ref.component("activity"), "append_spool") {
    title = "Append events to session spool"
    statement = "Appends normalized activity events to the per-session JSONL spool and compacts the file when it exceeds MAX_SPOOL_BYTES."
    description = "Ensures socketDir() exists with mode 0700, appends JSON lines with mode 0600, and best-effort compacts by rewriting the tail 75% of MAX_SPOOL_EVENTS when statSync().size exceeds MAX_SPOOL_BYTES."
    writes = [ref.component("activity").state("disk_spool")]
    effects = ["io"]
    preserves = [
        ref.invariant("activity_spool_mode_0600"),
        ref.invariant("activity_spool_bounded_cap"),
        ref.invariant("activity_write_before_live_delivery"),
    ]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("activity"), "read_spool") {
    title = "Read session activity spool"
    statement = "Loads valid activity events from the per-session JSONL spool, skipping malformed lines and capping returned history at MAX_SPOOL_EVENTS."
    description = "Returns an empty array if the spool is missing or unreadable; hasHookActivityInSpool inspects returned events to detect active hook harnesses."
    reads = [ref.component("activity").state("disk_spool")]
    effects = ["io"]
    preserves = [ref.invariant("activity_spool_bounded_cap")]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("activity"), "aggregate_activity") {
    title = "Aggregate raw events into rail"
    statement = "Normalizes paired tool events and folds them into phase headers, coalesced edits, subagent lanes, and file statistics."
    description = "Pairs PreToolUse/PostToolUse by callId, preserves separate SubagentStart/SubagentStop nodes when child work exists, suppresses duplicate agent-pushed read/edit/command events within 6s of hook events, and orders non-lockfile chips ahead of lockfiles."
    reads = [ref.component("activity").state("disk_spool")]
    writes = [ref.component("activity").state("folded_rail")]
    preserves = [ref.invariant("activity_hook_dedup_and_pair")]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("activity"), "open_entry") {
    title = "Open activity entry or diff"
    statement = "Opens the selected activity entry as a file tab, expanded group, detail Markdown tab, or unified Git diff tab."
    description = "Uses a SHA-256 path prefix for file and diff tab IDs so same-named files in different directories open into distinct tabs with isolated notes."
    reads = [ref.component("activity").state("folded_rail")]
    effects = ["io"]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("activity"), "claim_auto_open") {
    title = "Claim or clear auto-open marker"
    statement = "Atomically claims the per-session auto-open slot once so parallel hooks never double-split and dismissed panes stay closed."
    description = "tryClaimActivityAutoOpen creates <safe-session>.activity.opened with flag wx and mode 0600; clearActivityAutoOpen removes the marker on explicit session reset."
    writes = [ref.component("activity").state("disk_spool")]
    effects = ["io"]
    preserves = [
        ref.invariant("activity_spool_mode_0600"),
        ref.invariant("activity_dismissed_stays_closed"),
    ]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

# Measures (verified constants from src/activity.ts)

ael.Measure("activity_spool_events") {
    title = "Max retained spool events"
    statement = "Counts activity events retained in a per-session spool read or post-compaction rewrite."
    description = "Defined by MAX_SPOOL_EVENTS = 1500 in src/activity.ts; compaction keeps Math.floor(MAX_SPOOL_EVENTS * 0.75) = 1125 trailing events."
    scope = [ref.component("activity").state("disk_spool")]
    unit = "events"
}

ael.Measure("activity_spool_bytes") {
    title = "Spool compaction byte threshold"
    statement = "Measures the JSONL spool file size that triggers tail compaction during appendActivitySpool."
    description = "Defined by MAX_SPOOL_BYTES = 1_500_000 in src/activity.ts."
    scope = [ref.component("activity").state("disk_spool")]
    unit = "bytes"
}

# Invariants

ael.Invariant("activity_spool_mode_0600") {
    title = "Owner-only activity spool permissions"
    category = "security"
    statement = "Activity spool and auto-open marker files are created with mode 0600 inside a mode 0700 per-user directory."
    description = "appendActivitySpool and tryClaimActivityAutoOpen call mkdirSync(..., { recursive: true, mode: 0o700 }) and write/append with mode 0o600; existing files are not re-chmodded."
    scope = [ref.component("activity")]
    assumes = [ref.assumption("activity_spool_not_redacted")]
}

ael.Invariant("activity_spool_bounded_cap") {
    title = "Bounded activity spool history"
    category = "budget"
    statement = "Session activity reads return at most 1500 events and appends compact the spool after crossing 1,500,000 bytes."
    description = "readActivitySpool slices trailing events beyond MAX_SPOOL_EVENTS (1500). appendActivitySpool rewrites the tail 75% (1125 events) when file size exceeds MAX_SPOOL_BYTES (1_500_000); compaction errors are ignored."
    scope = [ref.component("activity")]
}

ael.Invariant("activity_hook_dedup_and_pair") {
    title = "Paired calls and hook deduplication"
    category = "consistency"
    statement = "Normalization pairs tool lifecycle calls by callId and suppresses redundant agent events when hooks capture the same action."
    description = "Within normalizeActivityEvents, agent-pushed read/edit/command events matching a hook event of the same kind and basename or command within 6000ms are dropped while semantic notes and explicit milestones remain."
    scope = [ref.component("activity")]
}

ael.Invariant("activity_write_before_live_delivery") {
    title = "Spool written before live delivery"
    category = "consistency"
    statement = "Activity events persist to the disk spool before any live Unix socket delivery or pane auto-docking occurs."
    description = "Allows capture to succeed before a companion pane exists and preserves events for startup hydration if socket delivery fails or times out."
    scope = [ref.component("activity")]
}

ael.Invariant("activity_dismissed_stays_closed") {
    title = "Dismissed activity pane stays closed"
    category = "consistency"
    statement = "A session auto-open marker claimed once suppresses repeat hook-triggered pane opens until explicitly reset."
    description = "Exclusive wx creation of <safe-session>.activity.opened ensures both parallel hooks and later edits after pressing q leave the pane closed until clearActivityAutoOpen runs."
    scope = [ref.component("activity")]
}

ael.Invariant("activity_auto_open_off_keeps_capture") {
    title = "Disabling auto-open preserves capture"
    category = "consistency"
    statement = "Setting activityAutoDock to false prevents automatic pane docking without stopping activity event capture into the spool."
    description = "ingestHookPayload always appends normalized events before checking autoOpen, BYPANE_ACTIVITY_AUTODOCK, and config.activityAutoDock."
    scope = [ref.component("activity")]
}

# Assumptions

ael.Assumption("activity_spool_not_redacted") {
    title = "Activity spool is not redacted"
    statement = "Activity spool entries may retain commands, file paths, errors, and output excerpts without secret redaction."
    description = "src/activity.ts stores serialized ActivityEvent objects directly; command classification, truncation, and byte compaction reduce noise and size rather than scrubbing credentials."
    if_broken = "Sensitive tokens or paths appearing in tool calls, commands, or error outputs remain readable on disk by the local user until the spool is reset or compacted."
}

# Code anchors and verifier bindings

impl.Bind(ref.component("activity").state("disk_spool")) {
    code = [
        impl.symbol("activitySpoolPathFor"),
        impl.symbol("activityAutoOpenedPathFor"),
        impl.symbol("MAX_SPOOL_EVENTS"),
        impl.symbol("MAX_SPOOL_BYTES"),
    ]
}

impl.Bind(ref.component("activity").state("folded_rail")) {
    code = [
        impl.symbol("AggregatedActivity"),
        impl.symbol("ActivityRailRow"),
        impl.symbol("ActivityFileEntry"),
        impl.symbol("buildActivityEntries"),
    ]
}

impl.Bind(ref.component("activity").operation("append_spool")) {
    code = [impl.symbol("appendActivitySpool")]
    verified_by = [
        impl.symbol("hook_ingestion_buffers_silently_without_auto_docking_hydrates_cleanly_and_auto_negotiates_mcp_activitymode"),
    ]
}

impl.Bind(ref.component("activity").operation("read_spool")) {
    code = [
        impl.symbol("readActivitySpool"),
        impl.symbol("hasHookActivityInSpool"),
    ]
    verified_by = [
        impl.symbol("hook_ingestion_buffers_silently_without_auto_docking_hydrates_cleanly_and_auto_negotiates_mcp_activitymode"),
    ]
}

impl.Bind(ref.component("activity").operation("aggregate_activity")) {
    code = [
        impl.symbol("aggregateActivity"),
        impl.symbol("normalizeActivityEvents"),
        impl.symbol("classifyShellCommand"),
        impl.symbol("extractTestSummary"),
    ]
    verified_by = [
        impl.symbol("activity_aggregator_folds_bursts_deduplicates_edits_infers_phases_branches_subagents_and_suppresses_hook_agent_duplicates"),
    ]
}

impl.Bind(ref.component("activity").operation("open_entry")) {
    code = [
        impl.symbol("openActivityEntry"),
        impl.symbol("openActivityDiff"),
    ]
    verified_by = [
        impl.symbol("activity_tui_expands_folded_groups_opens_files_on_enter_switches_milestones_files_all_filters_and_quotes_steps"),
        impl.symbol("activity_opens_same_named_files_into_distinct_tabs_with_disambiguated_titles_and_isolated_notes"),
    ]
}

impl.Bind(ref.component("activity").operation("claim_auto_open")) {
    code = [
        impl.symbol("tryClaimActivityAutoOpen"),
        impl.symbol("clearActivityAutoOpen"),
        impl.symbol("isSubstantiveActivityEvent"),
    ]
    verified_by = [
        impl.symbol("hook_auto_open_triggers_once_on_first_substantive_event_stays_closed_after_dismiss_and_obeys_auto_open_off"),
    ]
}

impl.Bind(ref.invariant("activity_spool_mode_0600")) {
    unverified = [
        impl.Gap {
            reason = "No automated test asserts the 0600 file mode or 0700 directory mode on spool and auto-open marker files."
        },
    ]
}

impl.Bind(ref.invariant("activity_spool_bounded_cap")) {
    unverified = [
        impl.Gap {
            reason = "No automated test writes more than MAX_SPOOL_EVENTS (1500) or MAX_SPOOL_BYTES (1,500,000) to verify read slicing or tail compaction."
        },
    ]
}

impl.Bind(ref.invariant("activity_hook_dedup_and_pair")) {
    verified_by = [
        impl.symbol("activity_aggregator_folds_bursts_deduplicates_edits_infers_phases_branches_subagents_and_suppresses_hook_agent_duplicates"),
    ]
}

impl.Bind(ref.invariant("activity_write_before_live_delivery")) {
    verified_by = [
        impl.symbol("hook_ingestion_buffers_silently_without_auto_docking_hydrates_cleanly_and_auto_negotiates_mcp_activitymode"),
    ]
}

impl.Bind(ref.invariant("activity_dismissed_stays_closed")) {
    verified_by = [
        impl.symbol("hook_auto_open_triggers_once_on_first_substantive_event_stays_closed_after_dismiss_and_obeys_auto_open_off"),
    ]
}

impl.Bind(ref.invariant("activity_auto_open_off_keeps_capture")) {
    verified_by = [
        impl.symbol("hook_auto_open_triggers_once_on_first_substantive_event_stays_closed_after_dismiss_and_obeys_auto_open_off"),
    ]
}

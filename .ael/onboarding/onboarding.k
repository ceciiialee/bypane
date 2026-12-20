import ael
import ael.impl
import ael.ref

# Onboarding interfaces

ael.Interface("hook_ingestion_contract") {
    title = "Multi-harness lifecycle hook contract"
    statement = "Normalizes stdin lifecycle hook JSON from Claude Code, Codex, Antigravity, and OpenCode into ActivityEvent records."
    description = "Supports Claude/Codex snake_case tool and subagent hooks, Antigravity hook responses (always printing {} and exiting 0), and OpenCode plugin events emitted by bypane-activity.js."
    mechanism = "format"
    compatibility = "Claude Code, Codex, Antigravity (agy), and OpenCode lifecycle hooks"
    delivery = "best-effort, fail-open (exit 0)"
}

ael.Interface("skill_installer_contract") {
    title = "Embedded agent skill contract"
    statement = "Distributes the embedded BYPANE_SKILL_MD guide with an ownership marker so setup and removal manage only bypane-owned files."
    description = "installSkillTo writes SKILL_MARKER followed by BYPANE_SKILL_MD into detected agent skill directories; removeSkillFrom deletes only files matching the managed marker."
    mechanism = "format"
    compatibility = "Embedded BYPANE_SKILL_MD with SKILL_MARKER comment"
}

# Onboarding boundary operations

ael.Operation(ref.component("onboarding"), "ingest_hook_payload") {
    title = "Ingest lifecycle hook payload"
    statement = "Parses a harness hook payload, appends normalized events to the session spool, and delivers live or auto-docks once."
    description = "Malformed JSON or empty event lists fail open without exiting non-zero. Writes to the disk spool via appendActivitySpool before checking socket existence, claiming auto-open once for substantive events when enabled, or sending activity_event IPC with a 300ms timeout."
    interface = ref.interface("hook_ingestion_contract")
    calls = [
        ref.component("activity").operation("append_spool"),
        ref.component("activity").operation("claim_auto_open"),
    ]
    effects = ["io"]
    preserves = [
        ref.invariant("activity_write_before_live_delivery"),
        ref.invariant("activity_dismissed_stays_closed"),
        ref.invariant("activity_auto_open_off_keeps_capture"),
    ]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("onboarding"), "run_setup_wizard") {
    title = "Run interactive setup wizard"
    statement = "Guides the user through CLI installation, host detection, preferences, skill installation, MCP registration, and hook setup."
    description = "Uses tui/prompt primitives styled with bypaneTheme from shell (src/ui.ts). installBypanePermanently attempts global npm install before falling back to ~/.local/share/bypane linked into ~/.local/bin/bypane."
    effects = ["io", "blocking"]
}

ael.Operation(ref.component("onboarding"), "run_hooks_subcommand") {
    title = "Manage harness activity hooks"
    statement = "Discovers, installs, removes, and configures auto-open behavior for Claude Code, Codex, Antigravity, and OpenCode hooks."
    description = "Non-destructively merges bypane hook entries into JSON hook bags for Claude/Codex/agy and writes a managed OpenCode plugin file containing OPENCODE_HOOK_MARKER. Subcommand auto-open on/off persists activityAutoDock in user config."
    effects = ["io"]
    satisfies = [ref.requirement("hybrid_activity_rail")]
}

ael.Operation(ref.component("onboarding"), "manage_mcp_targets") {
    title = "Register harness MCP servers"
    statement = "Discovers, installs, and removes bypane MCP server definitions across Claude, Codex, Antigravity, OpenCode, and Cursor."
    description = "Edits JSON mcpServers/mcp containers atomically (creating new files with mode 0600) and manages the [mcp_servers.bypane] section in Codex TOML configuration."
    effects = ["io"]
}

ael.Operation(ref.component("onboarding"), "manage_skill") {
    title = "Install or remove skill guide"
    statement = "Discovers agent skill directories and installs or removes the embedded BYPANE_SKILL_MD file."
    description = "Reads BYPANE_SKILL_MD directly from src/skill.ts and tags installed files with SKILL_MARKER for safe removal without deleting unrelated user skills."
    interface = ref.interface("skill_installer_contract")
    effects = ["io"]
}

ael.Operation(ref.component("onboarding"), "check_and_run_update") {
    title = "Check and install CLI updates"
    statement = "Checks the npm registry for newer stable @bypane/cli releases with a 24-hour cache and runs package-manager upgrades."
    description = "Compares semver while suppressing prerelease nags for stable installs, honors config.checkUpdates disable flags, caches results in update-check.json, and detects npm/pnpm/bun/yarn/npx/git install methods."
    effects = ["io"]
}

# Multi-component flow

ael.Flow("hook_to_spool_and_dock") {
    title = "Hook ingestion to spool and dock"
    statement = "Zero-token lifecycle hooks normalize tool calls, persist them to disk, and hydrate or auto-dock the companion pane."
    description = "Spool persistence always precedes socket inspection so no activity is lost when the pane is closed; auto-dock runs at most once per session on substantive events unless disabled."
    mode = "pipeline"
    trigger = ref.component("onboarding").operation("ingest_hook_payload")
    steps = [
        ael.Step(ref.component("onboarding").operation("ingest_hook_payload")) {
            action = "Parse Claude, Codex, agy, or OpenCode lifecycle JSON payload into normalized ActivityEvent items."
        },
        ael.Step(ref.component("activity").operation("append_spool")) {
            action = "Append normalized events to the 0600 per-session JSONL spool before inspecting socket state."
        },
        ael.Step(ref.component("activity").operation("claim_auto_open")) {
            action = "Claim the once-per-session auto-open marker on substantive events when no pane socket exists and auto-open is enabled, or suppress re-opening when a live pane exists."
        },
    ]
    effects = ["io"]
    satisfies = [ref.requirement("hybrid_activity_rail")]
    preserves = [
        ref.invariant("activity_write_before_live_delivery"),
        ref.invariant("activity_dismissed_stays_closed"),
        ref.invariant("activity_auto_open_off_keeps_capture"),
    ]
}

# Architectural decision

ael.Decision("hook_hybrid_capture") {
    title = "Hybrid zero-token hooks plus MCP fallback"
    statement = "bypane captures raw tool activity through zero-token lifecycle hooks and falls back to coarse MCP or CLI activity calls when hooks are inactive."
    rationale = "Introduced in v0.5.0 (commit 978e153) so Claude Code, Codex, Antigravity, and OpenCode sessions stream detailed file edits, tests, and subagent lanes into the Activity rail without spending agent tokens on per-tool MCP narration."
    motivated_by = [ref.requirement("hybrid_activity_rail")]
    governs = [
        ref.component("onboarding"),
        ref.component("activity"),
    ]
    assumes = [ref.assumption("setup_json_empty_fallback")]
}

# Assumptions

ael.Assumption("setup_json_empty_fallback") {
    title = "JSON installers fall back to empty"
    statement = "JSON-based MCP and hook installers fall back to an empty object when an existing settings file is unreadable or malformed."
    description = "Both readJsonSafe in src/mcp-register.ts and readJsonSafe in src/hooks.ts catch parse failures and return {}, leaving subsequent writes to overwrite invalid JSON rather than aborting setup."
    if_broken = "Running hook or MCP installation against a corrupted settings file can silently replace existing malformed content instead of preserving it."
}

# Code anchors and verifier bindings

impl.Bind(ref.interface("hook_ingestion_contract")) {
    code = [
        impl.symbol("parseHarnessHookPayload"),
        impl.symbol("normalizeToolCall"),
    ]
}

impl.Bind(ref.interface("skill_installer_contract")) {
    code = [
        impl.symbol("BYPANE_SKILL_MD"),
        impl.symbol("SKILL_MARKER"),
    ]
}

impl.Bind(ref.component("onboarding").operation("ingest_hook_payload")) {
    code = [
        impl.symbol("ingestHookPayload"),
        impl.symbol("parseHarnessHookPayload"),
    ]
    verified_by = [
        impl.symbol("hook_ingestion_buffers_silently_without_auto_docking_hydrates_cleanly_and_auto_negotiates_mcp_activitymode"),
        impl.symbol("hook_auto_open_triggers_once_on_first_substantive_event_stays_closed_after_dismiss_and_obeys_auto_open_off"),
    ]
}

impl.Bind(ref.component("onboarding").operation("run_setup_wizard")) {
    code = [
        impl.symbol("runSetupWizard"),
        impl.symbol("installBypanePermanently"),
    ]
    verified_by = [
        impl.symbol("skill_repo_file_matches_embedded_skill_md_installs_removes_safely_and_setup_wizard_persists_config"),
        impl.symbol("tui_prompt_selectprompt_works_cleanly_with_bypanetheme_for_setup_wizard"),
    ]
}

impl.Bind(ref.component("onboarding").operation("run_hooks_subcommand")) {
    code = [
        impl.symbol("runHooksSubcommand"),
        impl.symbol("discoverHookTargets"),
        impl.symbol("installHookTarget"),
        impl.symbol("removeHookTarget"),
    ]
    verified_by = [
        impl.symbol("4_harness_hooks_install_non_destructively_across_claude_codex_agy_opencode_remove_cleanly_and_parse_all_payloads"),
        impl.symbol("hook_auto_open_triggers_once_on_first_substantive_event_stays_closed_after_dismiss_and_obeys_auto_open_off"),
    ]
}

impl.Bind(ref.component("onboarding").operation("manage_mcp_targets")) {
    code = [
        impl.symbol("discoverMcpTargets"),
        impl.symbol("installMcpTarget"),
        impl.symbol("removeMcpTarget"),
        impl.symbol("runMcpSubcommand"),
    ]
    verified_by = [
        impl.symbol("bypane_setup_automatically_registers_and_cleanly_removes_mcp_across_claude_codex_antigravity_opencode_and_cursor"),
    ]
}

impl.Bind(ref.component("onboarding").operation("manage_skill")) {
    code = [
        impl.symbol("discoverSkillTargets"),
        impl.symbol("installSkillTo"),
        impl.symbol("removeSkillFrom"),
        impl.symbol("runSkillSubcommand"),
    ]
    verified_by = [
        impl.symbol("skill_repo_file_matches_embedded_skill_md_installs_removes_safely_and_setup_wizard_persists_config"),
    ]
}

impl.Bind(ref.component("onboarding").operation("check_and_run_update")) {
    code = [
        impl.symbol("checkForUpdate"),
        impl.symbol("getCachedUpdateInfo"),
        impl.symbol("runUpdateCommand"),
        impl.symbol("detectInstallMethod"),
    ]
    verified_by = [
        impl.symbol("update_checker_compares_semver_caches_for_24h_detects_install_methods_updates_safely_and_renders_tui_footer_badge"),
    ]
}

impl.Bind(ref.flow("hook_to_spool_and_dock")) {
    code = [
        impl.symbol("ingestHookPayload"),
    ]
}

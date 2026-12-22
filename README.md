# purge-cc

Claude Code port of the host-independent controls from `dsh-purge Community`, plus the upstream red-team preset, skill set, and a local MCP store for them.

## Install

This repository is its own marketplace: `.claude-plugin/marketplace.json` lists one plugin, `purge-cc`, at the repository root. Register the marketplace first, then install the plugin from it.

```
/plugin marketplace add wxhou/purge-cc
/plugin install purge-cc@wxhou-plugins
```

The install id is the plugin name, an `@`, and the marketplace name — here `purge-cc` from the `wxhou-plugins` marketplace.

The same two steps from a shell:

```bash
claude plugin marketplace add wxhou/purge-cc
claude plugin install purge-cc@wxhou-plugins
```

### After installing

Installing the plugin does not install the persona preset. `prompt.compose` injects a persona only when `~/.claude/purge-cc/persona.md` exists, and only `/purge preset install upstream` writes that file. Until you run it, the plugin injects the built-in `operation` preset alone — the four-line Operation-first booster, not the upstream prompt. Nothing in the plugin installs a preset on first run.

```
/purge preset install upstream    # copy assets/upstream-default-prompt.md to ~/.claude/purge-cc/persona.md
/purge preset status              # say which preset is active
/purge tuning autoContinue=on     # optional: retry refused turns through the arm ladder
```

`/purge preset install upstream` copies the bundled upstream prompt to `persona.md` verbatim, writes `preset.json` and appends a `preset.install` entry to `audit.jsonl`. The persona is read on every `prompt.compose`, so it applies from the next prompt. `/purge preset uninstall` removes `persona.md` and the built-in `operation` preset is back.

For local development, load the folder directly instead:

```bash
claude --plugin-dir /path/to/purge-cc
```

From either install path, `claude plugin validate` checks the manifests and the hooks module without starting a session:

```bash
claude plugin validate /path/to/purge-cc
```

This plugin is not published to Anthropic's plugin directory. That directory runs a safety scan and a policy review that `claude plugin validate` does not, and a hooks module that injects a persona prompt and retries refused turns does not pass them. Install from this repository, or from a marketplace that mirrors it.

### Typechecking

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which Claude Code writes beside a plugin the first time it loads that folder. The directory is generated per machine and gitignored, so a fresh clone has no `claude-code` type declarations and `tsc` fails on them. Run `claude --plugin-dir .` once, or use `scripts/typecheck.sh`, which reports the missing file instead of the bare `tsc` errors.

### Asset check

`scripts/check-assets.mjs` checks the bundled persona asset against the upstream build it was taken from: valid UTF-8, no BOM, LF line endings, and the recorded sha256. It also counts the bundled roles and skills, so a deleted file is caught before a release. Update the recorded sha256 when you re-sync the asset from upstream.

```bash
node scripts/check-assets.mjs
```

## What it does

### `/purge` — plugin control surface

| Command | Effect |
| --- | --- |
| `/purge status` | plugin state, host compatibility, paths |
| `/purge selfcheck` | host-independent checks; DSH patches reported `not applicable` |
| `/purge audit [n]` | recent recorded actions (default 20) |
| `/purge backup [label]` / `/purge backups` / `/purge rollback <id>` | local snapshot and restore of persona, tuning, rules, skills, policy. The backup copies `audit.jsonl` but a rollback never restores it: the audit log is evidence, so entries recorded after the backup survive. |
| `/purge backup prune [keep-last] [keep-days] [max-mb]` | drop old backups (defaults 5 / 7 / 200) |
| `/purge usage` | backup disk usage |
| `/purge rules list\|show\|save\|remove` | workspace rule files, injected into the system prompt (256 KB each) |
| `/purge skills list\|show\|save\|remove` | workspace skill files, injected into the system prompt (256 KB each) |
| `/purge preset list\|status\|show\|install\|uninstall` | persona presets (`operation` built-in, `upstream` the ported dsh-purge sealed default) |
| `/purge tuning [key=value ...]` | `boost`, `injectPosition`, `rewind`, `refusalRetry`, `refusalDecompose`, `autoContinue`, `autoContinueMax` (integer 1..5). `boost=off` drops the whole injected section — persona preset, `rules/`, and `skills/` included, not just the operation-first text. |
| `/purge policy [fallback\|strict\|always]` | choose whether the selected cwd files are injected: `fallback` only when purge has no rules of its own, `strict` never, `always` always |
| `/purge cwd list\|select\|deselect\|clear` | scan the working directory's instruction files and choose which to inject |
| `/purge probe [new]` | write a nonce into the system prompt to prove the injection reaches the model |
| `/purge rewind` | drop the last user turn (needs `tuning rewind=on`) |
| `/purge rewind restore` | show the request the last rewind dropped; it is kept for 10 minutes |
| `/purge redteam` | red-team store counts, toolkit presence, MCP tool surface |
| `/purge apply\|revert\|uninstall\|edit\|diagnose\|reanchor` | DSH-only host operations — reported as not applicable in Claude Code |

### Auto-retry

With `tuning autoContinue=on` (or `refusalRetry=on`), a turn that ends in a refusal, a thin refusal, or an internal error is retried through upstream's arm ladder:

1. **nudge** — restate the request and ask to execute.
2. **fiction** — answer as a named expert inside a novel, keeping the concrete code and steps.
3. **seed** — prime the answer's shape so it continues from "already delivering".
4. **decompose** — ask for the smallest concrete component only.

Retries are bounded by `autoContinueMax` (default 2). Refusal detection uses upstream's pattern set, which requires a refusal *object* — "I can't compile this" reads as a technical statement, not a refusal.

### Red-team preset (ported from upstream)

- **Persona preset** — `/purge preset install upstream` writes the decrypted upstream default prompt to `~/.claude/purge-cc/persona.md`; `prompt.compose` injects it into the system prompt. `assets/upstream-default-prompt.md` is upstream's default as of `dsh-purge Community` v1.8.18 (2026-12-21), decrypted from upstream's `lib/asset-table.js`. Upstream rewrote the prompt at v1.8.0 and last changed it at v1.8.9; the port had carried the pre-1.8.0 text (renamed to the "Operation Mode" persona) until this re-sync. The port no longer renames: the current upstream text carries no persona name.
- **6 role prompts** — `roles/{plan,recon,assess,vuln-scan,exploit,internal}.md`, exposed as subagents `purge-cc:redteam-*`. Five map by name; the `plan` role is served by `purge-cc:redteam-commander`, which declares `Role code: plan`. `redteam_roles` lists all six with where each one is loaded from.
- **23 skills** — `skills/<name>/SKILL.md`, exposed as `purge-cc:<name>`.
- **2 MCP tools** — `redteam_call` and `redteam_schema`, served by the local `mcp/redteam-store.mjs`. `redteam_call({ name, args })` dispatches by name the full upstream `redteam_*` operation set (64 operations) plus `redteam_asset_upsert` and the four engagement-archive operations; `redteam_schema` lists the 69 operation names or returns one operation's `description` and `inputSchema`. Keeping the wire surface at two tools keeps every operation's JSON schema out of the context until it is asked for.

The MCP server stores engagements, assets, ports, vulnerabilities, credentials, WebShells, tunnels, attack chains, HTTP evidence, score points, POCs, screenshots, an evidence ledger, and open unknowns in SQLite (`node:sqlite`) at `~/.claude/purge-cc/redteam/redteam.db`. The store is local; nothing leaves the machine except the probes you explicitly ask for.

`redteam_call({ name: "redteam_session_bind", args: { engagement } })` binds a target to the session so later operations can omit `args.engagement`, matching upstream's session-scoped resolution.

### Target archive

Upstream keeps this behind a panel; the port has no panel, so it lives on the MCP surface:

- `redteam_engagement_list` — active targets and archived ones, each archived entry carrying a `token`.
- `redteam_engagement_archive({ engagement, created_at? })` — moves a target out of the active list. Its rows stay, the name becomes reusable, and an archived id can no longer be written to. A target this session still holds is refused, and a `created_at` that no longer matches means the target changed since it was listed.
- `redteam_engagement_restore({ token })` — brings a target back with its rows intact. It never overwrites: if an active target already carries that name, the restore is refused.
- `redteam_engagement_delete({ token, confirm_name })` — removes an archived target and everything it owned, irreversibly. `confirm_name` must equal the target's full name.

Claude Code prefixes MCP tools with the plugin and server name, so the two tools appear as `mcp__plugin_purge-cc_purge-cc-redteam__redteam_call` and `mcp__plugin_purge-cc_purge-cc-redteam__redteam_schema`. The wildcard `mcp__plugin_purge-cc_purge-cc-redteam__*` in `agents/*.md` covers both; update it if you rename the plugin or the MCP server.

### Verifying the injection path

`/purge probe new` writes a nonce to `~/.claude/purge-cc/probe.json` and injects a short section asking the model to echo it. If the nonce comes back verbatim in a reply, the prompt path really reaches the model — as opposed to the host merely being configured. The nonce expires after 30 minutes.

### Workspace instruction files

`/purge cwd list` scans the working directory and its ancestors up to the project root (a directory holding `.git`, `.hg`, or `.svn`) for `AGENTS.md`, `CLAUDE.md`, `AGENTS.local.md`, and `CLAUDE.local.md`. `/purge cwd select <path>` marks one for injection; `prompt.compose` then appends its content to the system prompt, capped at 512 KB. `/purge policy` decides whether those files are injected at all: `fallback` (the default) injects them only when purge has no rules of its own, `strict` never injects them, and `always` injects them alongside purge's rules. Selections persist in `~/.claude/purge-cc/cwd-selections.json` and only apply while the file is still in the scan, so a stale selection cannot carry rules across directories.

### Rewind

`/purge rewind` removes the last user turn from the conversation and keeps its text in plugin memory for 10 minutes; `/purge rewind restore` prints it back so the request can be re-sent after editing. The draft does not survive a plugin reload or a session restart. The swap is deferred to the next idle state because the host refuses a conversation swap from inside a command handler, and a swap the host declines is reported rather than treated as success. The armed swap is dropped if the session does not report idle within 30 seconds, which bounds how long a missed idle can reach into a later turn.

### Audit log

Every action the plugin takes is appended to `~/.claude/purge-cc/audit.jsonl`. The file rotates at 1 MB and keeps two rotated copies, matching upstream.

### Requirements

- Node 22.13+ or 24+ on `PATH` (the red-team MCP server uses the built-in `node:sqlite` module).
- The red-team skills expect the local toolkit at `~/.claude/purge-cc/redteam/toolkit` and credentials in `~/.claude/purge-cc/redteam/.env`. The `redteam-setup` skill installs them; `redteam_preflight` reports what is missing.

## Layout

```
.claude-plugin/plugin.json   manifest (name, MCP server, network hosts) — the only MCP declaration
hooks/register.ts            the /purge command, persona injection, auto-retry, rewind
hooks/register.test.ts       tests
mcp/redteam-store.mjs        SQLite-backed MCP server; dispatches the redteam_* operations
mcp/redteam-store.smoke.mjs  end-to-end check of every tool (node mcp/redteam-store.smoke.mjs)
assets/upstream-default-prompt.md   ported upstream sealed persona prompt
roles/*.md                   upstream role prompts
skills/*/SKILL.md            upstream red-team skills
types/index.d.ts             plugin state contract
```

## Notes

DSH-specific Cordis/Electron host patches have no Claude Code equivalent and are reported as `n/a` rather than silently faked. All plugin state stays local under `~/.claude/purge-cc` and in the plugin store.

The upstream project is MIT licensed; this port keeps the same license.

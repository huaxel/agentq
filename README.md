# agentq

A local-first, capacity-aware dispatcher for coding agents. It knows which
models you can run through which subscription, how capable and expensive each
one is, how much quota each subscription has left right now, and which tasks
are open, and it uses that to pick a model for each job and run it through
`pi` with durable logs, verification gates, and isolated worktrees.

Agents can ask it directly over MCP (`bin/agentq-mcp.js`, see
[docs/mcp.md](docs/mcp.md)): capacity, model rankings, recommendations, and the
task queue, with write tools behind an explicit opt-in and human approval.

The subscription ROI tracker is the data source behind it, and a separate
repository ([roi-tracker](https://github.com/huaxel/roi-tracker), installed as `@juanbenjumea/roi-tracker`): it turns local
usage, subscription fees, quota windows, pricing, and benchmark data into
scores, a keep/review/cancel dashboard, and the quota snapshot routing reads.

The repository holds only code, the method's defaults and examples. Everything
personal — subscriptions and fees, path maps, usage, quota, prices, snapshots and
the queue — lives in a per-user directory outside the checkout (see Setup).

To compare two execution paths on the same tasks, see the [paired evaluation guide](docs/paired-eval.md).

## Setup

Runtime data comes from `AGENTQ_HOME`, never from the checkout:

```bash
export AGENTQ_HOME="$HOME/.config/agentq"   # the default when unset
agentq home init                            # create config/ + data/, seed the example setup
agentq home                                 # print the resolved home and which config files exist
```

Without `AGENTQ_HOME` the home is `${XDG_CONFIG_HOME:-~/.config}/agentq`.

| Location | Holds |
| --- | --- |
| `$AGENTQ_HOME/config/roi.config.json` | your subscriptions, fees, path maps, aliases (merged over the method defaults) |
| `$AGENTQ_HOME/config/runnables.json` | the model paths you can actually run |
| `$AGENTQ_HOME/config/execution-paths.json` | machine/harness inventory |
| `$AGENTQ_HOME/data/` | usage, quota, prices, snapshots, CSVs, the dashboard and the SQLite queue |
| `@juanbenjumea/roi-tracker/config/defaults/` | the method: score weights, tier thresholds |
| `config/defaults/` | Claude job permissions |
| `@juanbenjumea/roi-tracker/examples/home/config/` | fictional setup copied by `agentq home init` |

`agentq home init` never overwrites an existing file; pass `--force` to replace
it with the example. Every runtime path can still be overridden explicitly
(`AGENTQ_DB`, `AGENTQ_QUOTA`, `AGENTQ_ROI_CONFIG`, `AGENTQ_ROI_OUTPUT`, …), and
those overrides win over the home.

[`.env.example`](.env.example) names the home and path variables with commented
sample paths, and points at the rest. No Node entry point reads a `.env` file —
export the name in your shell, or pass the equivalent flag.

## Start here

**Requirements:** Node.js 22.19+, npm, and git. The recommended collector uses
[tokscale](https://github.com/junhoyeo/tokscale) through its local command or an
`npx` fallback; the legacy ccusage-compatible path remains available by
omitting `--tokscale`. `agentq` additionally expects `gh` and `pi`.

`package.json` declares `engines.node` `>=22.19.0` for the project, so the floor
holds for both install modes. Only the full-install graph supplies the reason
for that number: a full `npm ci` is the only install that pulls the Pi SDK
(`@earendil-works/pi-coding-agent` 0.84.1), which declares `>=22.19.0`. The SDK
is a development dependency because only the opt-in CUA feedback executor
imports it. `npm ci --omit=dev` installs the runtime dependencies alone — the
provider usage fetcher behind standard quota collection, `tokscale`, and the
dashboard and queue packages — so CUA feedback needs a full install.

Dispatch runs whichever `pi` the environment resolves on `PATH`, because
`pi-task.sh` runs bare `pi`. An `npm run` script has `node_modules/.bin`
prepended to `PATH`, so `npm run agentq` reaches a full install's pinned binary
there; a direct `node bin/agentq.js`, an installed `agentq`, or the MCP server
uses the effective `PATH` and starts your own `pi`.

```bash
npm ci
npm run check
```

### Build the ROI dashboard

```bash
npm run refresh -- --tokscale --daily   # collect, price, score, render; commits nothing
npm run tracker                         # terminal roll-up
npm run collect-quota                   # quota snapshot only
```

These run the installed [roi-tracker](https://github.com/huaxel/roi-tracker) package. Clone that repository for
everything else: CSV exports, multi-machine sync, benchmark data and the
dashboard container. Both read the same `AGENTQ_HOME`.

### Run the agent queue

```bash
npm run agentq                          # interactive terminal menu

# Scriptable flow for an issue you trust
npm run agentq -- enqueue --repo /path/to/repo --issue 42 --model auto --trusted
npm run agentq -- drain --verify 'npm test'
npm run agentq -- status
```

The queue is one SQLite database (`$AGENTQ_HOME/data/orchestrator.sqlite`),
shared with the orchestrator, dashboard and MCP server. Task ids are UUIDs;
`--id` accepts a unique prefix. A legacy `data/agentq.log` can be imported with
`npm run agentq -- import-log --log data/agentq.log`.

`--model auto` is routed at execution time from `$AGENTQ_HOME/config/runnables.json`, ROI
scores, and quota freshness (`--tier small|medium|big`, default `medium`).
Unknown or stale quota never counts as available, and an unroutable `auto` job
fails with its rejection reasons instead of falling back. Git jobs run in
per-job worktrees and remain available for review. Issue text is untrusted code,
so bare execution requires an explicit trust decision; use `--sandbox` for
untrusted work.

See **[docs/agentq.md](docs/agentq.md)** for dependencies, retries, verification,
the orchestrator, and Jules execution.

## What is useful today

| Capability | Command | Output |
| --- | --- | --- |
| Subscription keep/review/cancel roll-up | `npm run refresh` | `$AGENTQ_HOME/data/roi-dashboard.html` |
| Compact terminal ROI view | `npm run tracker` | stdout |
| Quota-aware model choice | `npm run resolve-model -- --tier medium` | provider/model id |
| Local autonomous issue queue | `npm run agentq` | `$AGENTQ_HOME/data/orchestrator.sqlite` + worktrees |
| HTTP task orchestrator | `npm run orchestrator` | `http://127.0.0.1:8090` |

## How the pieces fit

```text
local sessions + tokscale/ccusage ─┐
subscription fees + quota windows ─┼─> ROI pipeline ─> HTML + CSV + alerts
pricing + benchmark inputs ────────┘          │
                                             └─> quota/model routing ─> agentq
```

| Path | Responsibility |
| --- | --- |
| `@juanbenjumea/roi-tracker/` | the ROI package: session scanners, collection, pricing, economics, scoring, dashboard |
| `src/core/` | routing policy: catalog, capacity, routing, admission, AA estimates |
| `src/queue/` | SQLite task store, local and HTTP queue sources |
| `src/runners/` | worktrees, executors, result files, verification |
| `src/interfaces/` | CLI and menu (`cli/`), HTTP orchestrator and dashboard (`http/`), MCP server (`mcp/`) |
| `src/lib/` | quota resolution and refresh, live capacity, Google Sheets, model picker |
| `@juanbenjumea/roi-tracker/config/defaults/` | the method: score weights, partition maps, tier thresholds |
| `config/defaults/` | Claude job permissions |
| `@juanbenjumea/roi-tracker/examples/home/config/` | fictional setup `agentq home init` copies |
| `$AGENTQ_HOME/config/` | your setup: subscriptions, fees, provider mappings, aliases, runnables |
| `$AGENTQ_HOME/data/` | benchmark registry, per-machine usage bundles, quota, prices, snapshots, queue |
| `roam-plugin/` | read-only Pi Roam plugin (`local.agentq`): routing, capacity, queue and ROI inside Roam |

The implementation is plain CommonJS on Node 22. Runtime code imports two
external packages — the provider usage fetcher and `ws` for the dashboard — and
runs `tokscale` from `PATH`, with an `npx` fallback. Development adds Biome,
TypeScript, and the pinned Pi SDK, whose `node_modules/.bin/pi` is a separate
install from any `pi` on `PATH`.

## Documentation

- [ROI tracker and data collection](https://github.com/huaxel/roi-tracker/blob/main/docs/roi-tracker.md)
- [agentq, orchestrator, and Jules](docs/agentq.md)
- [Data pipeline design and source caveats](https://github.com/huaxel/roi-tracker/blob/main/docs/data-pipeline.md)
- [Knowledge factory: store, CLI, and gate](docs/knowledge-factory.md)
- [Knowledge factory design rationale](docs/knowledge-factories-design.md)
- [Pi Roam plugin: `local.agentq`](docs/pi-roam-plugin.md)
- [Model tier policy](.agents/skills/agentq/references/MODEL-TIERS.md)
- [Reading and writing Google Sheets: gsheet CLI](docs/gsheet.md)

[AGENTS.md](AGENTS.md) is the contributor entry point: the contracts the checks
enforce, the Node requirement, and the verification commands.

## Architecture

| Layer | Path | Responsibility |
| --- | --- | --- |
| Core | `src/core/` | catalog (runnables x ROI scores, AA estimates), capacity (quota freshness), routing, auto-model, admission, issue input |
| Queue | `src/queue/` | SQLite task store shared by the CLI, orchestrator and MCP server |
| Interfaces | `src/interfaces/mcp/`, `src/interfaces/cli/` (`bin/agentq.js`), `src/interfaces/http/` | MCP server, CLI/menu, HTTP orchestrator |
| Runners | `src/runners/execute.js`, `pi-issue.sh`, `claude-issue.sh`, `pi-workflow.sh` | worktrees, executors (pi / Claude Code), verification |
| Data sources | `@juanbenjumea/roi-tracker/` | usage, quota, pricing, scoring, dashboard |

Dependencies only point down: `src/core/**` never imports the queue, runner,
or interface layers, and interfaces never import each other. AgentQ reaches the
ROI package only through its `exports` (`test/layering.test.js`), and the ROI
package never reaches AgentQ (its own `test/boundary.test.js`).
`$AGENTQ_HOME/config/runnables.json` lists what can be dispatched; routing only
considers a runnable whose subscription in `$AGENTQ_HOME/config/roi.config.json`
is active and whose quota data is fresh.

Tests use synthetic fixtures under `@juanbenjumea/roi-tracker/testdata/home/`; real configuration and
usage remain in `AGENTQ_HOME` and are not part of the repository.

## Development

`npm run typecheck` is two scoped gates, not a whole-tree TypeScript port.
`tsc --noEmit` checks only the JavaScript files that opt in with `// @ts-check`
(today `src/core/path-health.js`); `scripts/check-js-syntax.js` runs
`node --check` over every `.js`, `.mjs` and `.cjs` file in `src/`, `bin/` and
`scripts/`. Widening the type boundary means annotating one more leaf with
`// @ts-check` and keeping it at zero diagnostics.

The full CI gate runs on every push and pull request. Generated dashboards,
CSVs, quota snapshots, SQLite databases, and queue logs are ignored.

## Safety boundaries

- This repository is public. Usage bundles, fees and quota stay in `AGENTQ_HOME`;
  if you sync that home with git, keep its repository private.
- Collection stays local unless `--sync-git` is explicit.
- `agentq` treats issue bodies as executable, untrusted input.
- Set `AUTH_TOKEN` for a non-local orchestrator. Orchestrator CORS is off by default; if a separate web
  origin must call it, list exact origins in `AGENTQ_CORS_ALLOWED_ORIGINS`
  (comma-separated).

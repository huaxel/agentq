# Daily ROI Tracker and Pi Session Attribution

Commands for the ROI dashboard and how pi session files feed cost attribution.

## Daily ROI Tracker

The everyday command is:

```bash
npm run refresh
```

This collects usage if the local bundle is stale, refreshes pricing, runs the pipeline, and renders the dashboard.

| Command | When to use |
|---|---|
| `npm run refresh` | Default daily refresh |
| `npm run refresh:fresh` | Force usage collection now |
| `npm run refresh:quick` | Skip pricing and reuse a matching bundle for 60 min |
| `npm run pipeline` | Recompute scores from existing data files |
| `npm run render` | Regenerate `<home>/data/roi-dashboard.html` from `<home>/data/roi-output.json` |
| `npm run export-csv` | Produce `<home>/data/ccagg-by-model.csv`, `ccagg-by-model-path.csv` and `ccagg-daily.csv` |

### Multi-machine usage

On each machine run:

```bash
npm run collect -- --tokscale --daily  # local bundle only
npm run collect:sync                    # explicit commit + push when wanted
npm run refresh -- --no-collect
```

The pipeline sums all `<home>/data/usage-imports/*.json` bundles. **Do not delete other hosts' bundles.** Git synchronization is off by default; only `--sync-git`, `collect:sync`, or `refresh:sync` may commit and push — and they commit inside the home, when the home is itself a git repository.

### Benchmark data

- `<home>/data/benchmark-inputs.json` is the maintained benchmark registry.
- An ignored root `ModelBenchmark_v4.xlsx` is an optional editing bridge for `npm run export`; it is not required to build.
- Formula logic lives in `src/roi-tracker/score.js` and `values.js`; the weights are `config/defaults/roi.json` merged with `<home>/config/roi.config.json`.
- Golden fidelity runs automatically inside `npm run check` (`npm run verify` standalone also works).
- After deliberate registry edits (new/corrected benchmark rows), re-freeze the snapshot with `npm run golden:refresh`.

## Pi Session & Cost Attribution

The ROI pipeline attributes costs to subscription paths by reading **pi's session files** directly.

### How it works

Pi writes every assistant message to a JSONL session file in `~/.pi/agent/sessions/`. Each message includes:

- **provider** — the provider that served the response
- **model** — the model id
- **usage.cost** — pre-priced cost breakdown (input, output, cacheRead, cacheWrite, total)
- **timestamp** — ISO date used for daily aggregation

The scanner (`src/lib/pi-session-scanner.js`):

1. Walks **all** pi session stores — default `~/.pi/agent/sessions`, any `PI_CODING_AGENT_DIR/sessions`, and `~/.omp/agent/sessions` (deduped)
2. Parses each line, extracting assistant messages with cost data
3. Filters to an inclusive date range (prunes old files via mtime for efficiency)
4. Normalizes provider names via `PROVIDER_ALIASES` (e.g. `opencode-go` → `opencodego`)
5. Maps each normalized provider → path ID using `config.roi.config.json[providerPathMap]`
6. Aggregates into per-path, per-provider, and per-model cost buckets

For zero-cost entries (Umans agreement pricing, free-tier models), it falls back to computing cost from token counts × list prices using `modelPriceAliases`.

### Reading session data

```js
const { scanPiSessions } = require('./src/lib/pi-session-scanner.js');

// All sessions since a date
const result = scanPiSessions('20260601', { umans: 'umans', opencodego: 'go' });
console.log(result.perPath);      // { umans: 33.12, go: 4.89, ... }
console.log(result.perProvider);  // { 'opencode-go': { total: 4.89, models: {...} } }
console.log(result.providerRecords); // per-message records with date/model/provider/cost/tokens
```

### Why this matters

The pi session scanner replaces the old `modelPathPatterns` approach. It's the **only** way to attribute costs by provider for pi usage — ccusage daily's `modelBreakdowns` drop the provider field entirely. Since 2026-08 it scans **all** pi stores (default `~/.pi/agent/sessions`, any `PI_CODING_AGENT_DIR/sessions`, and `~/.omp/agent/sessions`) — reading only one store silently undercounts by ~15× (see git history: firepass $0 → $2.4k).

Tokscale (`npm run collect-tokscale`, `VALUE_RUN_SOURCE=tokscale`) is an alternative provider-attribution source with the same per-provider view; its JSON has no per-day dates, so keep ccusage for daily-granular numbers.

### Raw session inspection

```bash
# Peek at a session file
tail -5 ~/.pi/agent/sessions/*/*.jsonl | head -20

# Extract cost data from all recent sessions
jq -r 'select(.type=="message" and .message.role=="assistant") | {timestamp: .timestamp, provider: .message.provider, model: .message.model, cost: .message.usage.cost.total}' ~/.pi/agent/sessions/*/*.jsonl

# Check what providers pi has used
jq -r 'select(.message.role=="assistant") | .message.provider' ~/.pi/agent/sessions/*/*.jsonl | sort -u
```

### Key files

| File | Role |
|---|---|
| `src/lib/pi-session-scanner.js` | Scanner + parser + aggregator |
| `test/pi-session-scanner.test.js` | Tests for pruning, provider records, safety windows |
| `docs/data-pipeline.md` | How pi sessions fit into the overall data pipeline |
| `docs/roi-tracker.md` | ROI tracker reference |
| [`PIPELINE-DATA.md`](PIPELINE-DATA.md) | End-to-end pipeline data flow |

---
name: agentq
description: Interact with the agentq repo — a capacity-aware coding-agent dispatcher (queue, routing, MCP server) backed by an AI subscription ROI tracker and a pi session cost-attribution scanner. Use when editing code, running the ROI pipeline, dispatching agent jobs, debugging the agent queue, resolving quota-aware models for subagents, or investigating pi session cost attribution.
metadata:
  version: 2.0
  repo: agentq
  pathMap: <home>/config/roi.config.json
  quotaData: <home>/data/quota.json
---

# agentq

agentq turns GitHub issues into reviewable coding-agent runs (local SQLite queue or
HTTP orchestrator) and tracks subscription ROI from pi session costs. This page keeps
the commands you run first and the rules that prevent real damage; the guides live in
`references/` and `docs/`.

## Quick Reference

| When you want to… | Run this |
|---|---|
| Refresh the ROI dashboard (default daily) | `npm run refresh` |
| Enqueue a GitHub issue for agentq | `npm run agentq -- enqueue --repo . --issue <N> --model auto` |
| Drain the agentq queue | `npm run agentq -- drain --verify 'npm test'` |
| Inspect execution paths/models/quota facts without choosing | `node bin/capacity.js` |
| Resolve a legacy queue tier to a model | `node src/lib/quota-resolver.js --tier medium --json` |
| Update workflow model tiers (before drain) | `./bin/update-workflow-tiers.sh` |

## Rules

1. **Your data lives in the home, never the checkout.** `src/lib/home.js` resolves
   `$AGENTQ_HOME`, else `${XDG_CONFIG_HOME}/agentq`, else `~/.config/agentq`; nothing
   falls back to the repository. Config is `<home>/config/roi.config.json`; generated
   artifacts (`roi-dashboard.html`, CSVs, `pricing.json`, `roi-output.json`) live there
   and are never committed or hand-edited.
2. **Jobs default to untrusted.** `run-next` refuses them unless you supply `--trusted`,
   `--sandbox <wrap>` or `--allow-untrusted`. `agentq` and `pi-task.sh` run `pi` headless
   with full user rights, so treat task text as untrusted code.
3. **The queue is `<home>/data/orchestrator.sqlite`, not `agentq.log`.** The DB is shared
   by local mode, orchestrator, dashboard and MCP server; the old JSONL log is imported
   once with `import-log`.
4. **Never delete another host's `<home>/data/usage-imports/*.json`.** The pipeline sums
   every bundle. Git sync is off by default — only `--sync-git`, `collect:sync` and
   `refresh:sync` commit and push, inside the home.
5. **Capacity facts come from `node bin/capacity.js`.** Shepherdr uses
   `shepherdr/profiles/*/profile.json`, not `subagents.agentOverrides`; do not treat the
   legacy update scripts as the capacity API.
6. **Never commit `AUTH_TOKEN`, API keys, or the queue database.** The Docker dashboard is
   read-only without auth and binds loopback by default; set `REFRESH_TOKEN` for remote
   mutations and prefer `tailscale serve` over a public bind.

## Verification

```bash
npm run lint        # biome
npm run typecheck   # tsc --noEmit + node --check
npm test            # node --test
npm run ci          # full gate; `just ci` is a thin alias
```

## References

- [`references/ARCHITECTURE.md`](references/ARCHITECTURE.md) — repo layout, key stack, home directory contract, data-file map.
- [`references/ROI-TRACKER.md`](references/ROI-TRACKER.md) — ROI commands, multi-machine usage, benchmark data, pi session cost attribution.
- [`references/MODEL-TIERS.md`](references/MODEL-TIERS.md) — tier routing, intelligence floors, quota data, role mapping, resolver key files.
- [`references/WORKFLOW.md`](references/WORKFLOW.md) — queue commands and options, conventions, headless pi wrappers, orchestrator API, Jules dispatch.
- [`references/PIPELINE-DATA.md`](references/PIPELINE-DATA.md) — end-to-end data flow from sources to dashboard.
- `docs/agentq.md`, `docs/roi-tracker.md`, `docs/data-pipeline.md`, `docs/capacity.md` — narrative guides.

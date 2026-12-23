## [0.1.0]

### Added

- First read-only snapshot of AgentQ capacity, queue counts and ROI summary.
- Recommended routes for the `small`, `medium` and `big` tiers, from AgentQ's
  own routing, with the rejection reason when no route is eligible.
- The AgentQ app page: recommended routes, capacity, queue, ROI and read errors,
  with a Refresh action.

### Security

- The snapshot is admitted to the Pi's owner only (`admitOwner`), as Pi Roam
  keeps its own device-level objects. A non-owner sees the refusal and none of
  the data.

### Fixed

- A denied hold shows an unavailable message instead of loading forever.
- A home that was never set up reports one actionable line
  (`no setup at <home> - run 'agentq home init'`) instead of the same `ENOENT`
  twice, and repeated causes are listed once.
- A path whose quota data is stale reads `unknown (quota data stale)` instead of
  showing core's placeholder percentage as if it were measured.
- Cost per MTok keeps the CLI's precision (two decimals from $1, four below),
  so a fraction-of-a-cent path no longer reads `$0.00`; quota left is worded
  "% left" as the CLI words it.
- A tier with no eligible route names one rejected model and the check it failed,
  not the first check it passed.
- ROI is shown with two decimals, as AgentQ's dashboard shows it.
- The queue database path honours `AGENTQ_DB`, `AGENTQ_ORCHESTRATOR_DB` and
  `ORCHESTRATOR_DB` in the order the CLI does, ignoring blank values.

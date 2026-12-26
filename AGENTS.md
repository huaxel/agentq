# AGENTS.md

Repository-specific rules for coding agents. The narrative guides stay in
[`docs/`](docs/) and [`.agents/skills/agentq/SKILL.md`](.agents/skills/agentq/SKILL.md);
this file only names the contracts the checks enforce, where they live, and how
to run them.

## Requirements

Node.js 22.19+ (`engines.node`), npm and git. The source is plain CommonJS on
Node 22 with no TypeScript emit: `tsc --noEmit` type-checks only the files that
opt in with `// @ts-check`, which today is `src/core/path-health.js`.
`npm ci --omit=dev` installs the runtime dependencies; the Pi SDK, needed only
by the opt-in CUA feedback executor, comes with a full `npm ci`.

Token counting and subscription ROI live in [roi-tracker](https://github.com/huaxel/roi-tracker), installed as
`@juanbenjumea/roi-tracker` from a pinned git tag. AgentQ depends on it, never the reverse, and
nothing in `src/core` loads without it. To work on both at once, use
`npm install --no-save ../roi-tracker`.

`roam-plugin/` is another package with its own `package.json`, its own
dependencies and a higher `engines.node` (`>=26.15.1`, Pi Roam's). Root
`npm ci` does not install it, and it is not an npm workspace: it is a Pi Roam
plugin source that happens to live in this checkout.

## Source of truth

- Runtime paths: `@juanbenjumea/roi-tracker/lib/home.js`. The home is `$AGENTQ_HOME`, else
  `${XDG_CONFIG_HOME}/agentq`, else `~/.config/agentq`. For every other path the
  order is an explicit option, then that file's environment variable, then the
  home. Nothing falls back to the checkout.
- Layer edges: `test/layering.test.js` (`ALLOWED`). Dependencies point down:
  `src/core/**` reaches only core and the ROI modules in `CORE_ROI_LEAVES`, and
  an interface never imports a different interface. Fix a violation by moving
  code, not by widening the table.
- Package seam: the ROI package's `exports` list all that AgentQ may import. To
  take a new version, move the tag in `package.json` and run the gate. The runtime
  contract is the files in the home: `quota.json` and `roi-output.json`.
- Checkout isolation: `test/no-repo-data-paths.test.js` fails when `src/` or
  `bin/` builds a path into the checkout's `data/` or `config/`
  (`config/defaults/` excepted), or when git tracks such a file.
- The Pi Roam plugin's read contract: `test/roam-plugin-contract.test.js` builds
  a home with AgentQ's own producers (queue schema, `buildEconomics`,
  `underwaterAlerts`), runs `roam-plugin/lib/snapshot.ts` over it and asserts the
  figures. Change the `tasks` schema or the `roi-output.json` export and that
  test says which reader to update. The module it imports must stay free of
  runtime imports beyond Node's builtins.

Environment variables are listed in [`.env.example`](.env.example). No Node
entry point reads a `.env` file: export them in the shell or pass the flag.

## Verification

```bash
npm run lint                                                     # biome
npm run typecheck                                                # tsc --noEmit + node --check
node --test test/layering.test.js test/no-repo-data-paths.test.js # focused
npm test                                                         # node --test, whole suite
npm run test:roam-plugin                                         # plugin type check + both suites (skipped without its node_modules)
just ci                                                          # full gate, isolated fixture home
```

`just` recipes are thin aliases for `package.json` scripts; add new work as an
npm script first. `npm test` discovers `test/`; the plugin keeps
its own commands (`npm run verify` in `roam-plugin/`) and
[docs/pi-roam-plugin.md](docs/pi-roam-plugin.md) explains what its gate covers.

## Tests

- Fixtures only. `@juanbenjumea/roi-tracker/testdata/home/` is the synthetic setup behind
  `just ci`; never point a test at a real
  operator home.
- A test that needs runtime state creates a temp directory and sets
  `AGENTQ_HOME` (see `test/home-cli.test.js`); a spawned command that cannot rely
  on that also gets a temp `HOME`.
- Personal configuration, usage bundles, databases and generated artifacts live
  under the home and stay out of the repository.

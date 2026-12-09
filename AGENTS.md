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

## Source of truth

- Runtime paths: `src/lib/home.js`. The home is `$AGENTQ_HOME`, else
  `${XDG_CONFIG_HOME}/agentq`, else `~/.config/agentq`. For every other path the
  order is an explicit option, then that file's environment variable, then the
  home. Nothing falls back to the checkout.
- Layer edges: `test/layering.test.js` (`ALLOWED`). Dependencies point down:
  `src/core/**` reaches only core and the listed lib leaves, an interface never
  imports a different interface, and the ROI tracker never reaches core. Fix a
  violation by moving code, not by widening the table.
- Checkout isolation: `test/no-repo-data-paths.test.js` fails when `src/` or
  `bin/` builds a path into the checkout's `data/` or `config/`
  (`config/defaults/` excepted), or when git tracks such a file.

Environment variables are listed in [`.env.example`](.env.example). No Node
entry point reads a `.env` file: export them in the shell or pass the flag.
Docker Compose is the only consumer that interpolates a `.env` file, for
`docker-compose.yml`.

## Verification

```bash
npm run lint                                                     # biome
npm run typecheck                                                # tsc --noEmit + node --check
node --test test/home.test.js test/no-repo-data-paths.test.js     # focused
npm test                                                         # node --test, whole suite
just ci                                                          # full gate, isolated fixture home
```

`just` recipes are thin aliases for `package.json` scripts; add new work as an
npm script first.

## Tests

- Fixtures only. `testdata/home/` is the synthetic setup behind
  `npm run verify:fixtures` and `just ci`; never point a test at a real
  operator home.
- A test that needs runtime state creates a temp directory and sets
  `AGENTQ_HOME` (see `test/home-cli.test.js`); a spawned command that cannot rely
  on that also gets a temp `HOME`.
- Personal configuration, usage bundles, databases and generated artifacts live
  under the home and stay out of the repository.

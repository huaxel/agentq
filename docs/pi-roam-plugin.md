# Pi Roam plugin: `local.agentq`

`roam-plugin/` is a [Pi Roam](https://pi.dev) plugin that shows AgentQ's routing,
capacity, queue and subscription ROI inside Roam. It is a separate package nested
in this repository: the checkout stays the source of the routing method, the
plugin is one consumer of it.

It is read-only. There is no `enqueue`, `cancel` or any other write member, and
nothing in the plugin writes to the AgentQ home.

## What it serves

| Piece | Name | Content |
| --- | --- | --- |
| Remote object | `local.agentq.snapshot` | one `snapshot` method answering the whole view below |
| App | `local.agentq.app` | page rendering that snapshot, with a Refresh action |

One snapshot carries:

- **Recommended routes** — AgentQ core's `recommend()` for the `small`,
  `medium` and `big` tiers: the chosen runnable, its path, the quota left and
  the effective cost per Mtok, or the rejection count and the first rejection
  reason when nothing is eligible.
- **Capacity** — `getCapacity()`: one row per runnable path with its state
  (`available`, `saturated`, `unknown`), the percent of quota left in the
  binding window, the next reset and staleness. An `unknown` path shows its
  state and reason, never a percentage: core answers a placeholder there (no
  windows means 100, stale data keeps an old figure), which the CLI drops for
  the same reason.
- **Queue** — `tasks` rows counted by status, read from
  `$AGENTQ_HOME/data/orchestrator.sqlite` opened read-only.
- **Subscription ROI** — the summary of `$AGENTQ_HOME/data/roi-output.json`:
  generation time, total spend, underwater alert count, and each path's ROI and
  status.
- **Read errors** — every degradation is reported as a line instead of an empty
  card, so a home with no setup is distinguishable from an idle queue. Each cause
  is listed once: a Pi that never ran `agentq home init` gets one line
  (`agentq: no setup at <home> — run 'agentq home init' or set AGENTQ_HOME`)
  rather than the same `ENOENT` twice.

**Admission is the Pi's owner**, through Pi Roam's own `admitOwner`
(`@earendil-works/pi-roam/v1/server`): it derives from `OwnerAccess`, which reads
the flag from the person's row live, so a flag taken away cuts a held object off.
Everyone else — another person on the Pi, a session's agent, the server
principal — is refused, and the app tells them the data is the owner's rather
than drawing any of it.

That gate is deliberate. The AgentQ home holds subscription fees, what each
subscription returned, and how this machine's quota is being spent: the same
kind of device-level data Pi Roam keeps behind `admitOwner` for its own objects.
If you want other people on a shared Pi to see the panel, that is a policy
change to make here, not a default.

The app shows an unavailable message for a refused hold and an error line for a
failed one.

## Which paths it reads

The plugin resolves paths through AgentQ itself, so it cannot disagree with the
CLI:

- **Home** — `AGENTQ_HOME`, else `${XDG_CONFIG_HOME}/agentq`, else
  `~/.config/agentq` (`@juanbenjumea/roi-tracker/lib/home.js`).
- **Queue database** — `AGENTQ_DB`, `AGENTQ_ORCHESTRATOR_DB`,
  `ORCHESTRATOR_DB`, then `<home>/data/orchestrator.sqlite`, matching the three
  entry points that name it differently.
- **ROI export** — `<home>/data/roi-output.json`.

The plugin needs the AgentQ checkout to require core. It looks for the checkout
as the plugin folder's parent, so a plugin source that points at `roam-plugin/`
in this repository works with no configuration. The checkout needs its own
`npm ci`: core loads the ROI package through `node_modules`. When the plugin has been copied
away from the checkout, point it at the checkout explicitly:

```sh
AGENTQ_ROOT=/path/to/agentq
```

Without a usable checkout the snapshot reports
`agentq root: set AGENTQ_ROOT to the agentq checkout` and shows nothing else. That
is deliberate: the home, the queue database and the ROI export are all resolved
through AgentQ core, so those rules have one owner and the plugin holds no copy
of them.

`test/installed.test.ts` exercises exactly this: it copies the plugin out of the
repository the way an install does and holds the snapshot through the copy, once
with `AGENTQ_ROOT` set and once without.

## Install into a Pi

Pi Roam installs a plugin *source*, which can be a folder. From the checkout:

```sh
pi-roam plugin check roam-plugin          # what Pi Roam would find, before anything runs
pi-roam plugin install "$PWD/roam-plugin" # asks first; --yes when there is no terminal
pi-roam plugin list                       # its name, where it came from, whether it is on
```

`install` needs the Pi's server running; `apply` rolls later changes out to it.
The source stays the `roam-plugin/` folder, so the plugin keeps finding the
checkout beside it and needs no `AGENTQ_ROOT`. The panel is the **AgentQ** app,
and its snapshot is the owner's (see above). Nothing here is run by the
repository's own checks: they stop at `plugin check`.

## Develop and check

```sh
cd roam-plugin
npm install --ignore-scripts
npm run format          # biome check --write
npm run verify          # typecheck, lint, both test suites
```

`npm run verify` is the whole local gate: `tsc -p .`, Biome, the
snapshot/server/installed suites and the app's page tests. It comes apart as
`npm run typecheck`, `npm test` (the `.ts` suites), `npm run test:page` (the
`.tsx` ones, on Pi Roam's page stand-ins) and `npm run check` (type check plus
lint). `npm run check:manifest` is the one step outside it, because it needs a
Pi Roam CLI whose Node requirement your Node meets (`1.11.0` wants
`>=26.15.1`); with an older Node run the `pi-roam` already on your `PATH`.

**What `pi-roam plugin check` does and does not catch.** It validates the
manifest and the plugin's identity: a bad `icon` is a warning, a `plugin(name)`
that disagrees with `plugin.json` is an error. It does **not** read the facets'
code — a plugin with `web.tsx` deleted, a bogus named import, or a facet that
throws while loading still passes it. That is why the type check and the two
facet-loading suites are the gate, and why the pairs travel together: `tsc`
catches the import, the server suite loads `server.ts`, and the page suite loads
`web.tsx` and draws the app.

The repository's gate (`npm run test:roam-plugin`) runs `npm run typecheck` and
both suites, and leaves the manifest check to `npm run check:manifest`, so a
Node too old for the plugin's own Pi Roam CLI cannot make the suite red.

None of this touches a running Pi. Installing the plugin into a Pi Roam server
is a separate, explicit step.

## How the repository keeps it honest

Two checks tie the plugin to the checkout it reads:

- `test/roam-plugin-contract.test.js` (part of `npm test`) does not describe the
  formats, it produces them: the queue is built with AgentQ's own schema, and the
  ROI export's economics and alerts come from `buildEconomics` and
  `underwaterAlerts`. Then it runs the plugin's `readSnapshot` over that home and
  asserts the figures — counts, each path's `effMult` and `status`, the spend, the
  alert count, capacity headroom and the routed model. A rename on the producer
  side or a misread on the plugin side turns one of those numbers, so the
  plugin's own fixtures cannot drift unnoticed. Importing the plugin's module from
  the repository suite also keeps that reader free of runtime imports: anything it
  needed beyond Node's builtins would be missing on a fresh clone.
- `npm run test:roam-plugin` runs the plugin's type check and both suites from
  the repository gate when `roam-plugin/node_modules` is installed, and prints a
  skip line when it is not, so a fresh clone needs no extra install to pass
  `npm run ci`. `npm test` discovers `test/` only: the plugin
  keeps its own test commands, and its `.tsx` page tests need Pi Roam's
  page-test entry that the root suite does not load.

`roam-plugin/package.json` is not a workspace of the root package: the plugin
keeps its own dependencies because Pi Roam provides React, Elanor and Chord at
runtime, and its `devDependencies` pin the Pi Roam build its types come from.

# AgentQ

A read-only Pi Roam plugin that surfaces AgentQ's routing recommendations, capacity, task queue and subscription ROI inside Roam. Only the Pi's owner holds it (`admitOwner`): the home holds fees, spend and per-path ROI.

The plugin lives in `roam-plugin/` in the AgentQ checkout. It reads AgentQ's existing home (`AGENTQ_HOME`) through the core snapshot module and never mutates the queue or ROI files. It finds the checkout as the plugin folder's parent when run from the repository, or through `AGENTQ_ROOT` when Pi Roam has copied the plugin elsewhere.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test                # snapshot, server and installed-layout suites
npm run test:page       # the app on Pi Roam page stand-ins
```

Run the check from this folder. `pi-roam plugin check .` validates the plugin without touching a running Pi; installing it as a plugin source is a separate, explicit step.

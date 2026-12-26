# Thin aliases only: every recipe calls an npm script, because package.json is
# the source of truth for the task runner. Add new work as an npm script first.
set shell := ["bash", "-euo", "pipefail", "-c"]

# Full isolated gate (lint, typecheck, tests, plugin and knowledge checks).
ci:
    npm run ci:isolated

# The same checks against the current AGENTQ_HOME.
check:
    npm run check

lint:
    npm run lint

typecheck:
    npm run typecheck

test:
    npm test

# Schema + frozen-case gate for the knowledge store (part of check).
knowledge:
    npm run knowledge:check

# Scheduled reporting: staleness, contradictions, dead knowledge.
knowledge-report:
    npm run knowledge:report

install:
    npm ci

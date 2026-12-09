# Make queue status readable

Show `agentq status` as a table with ID prefix, status, kind, age, model and
subject. Show the newest tasks first. Support exact `--status` and `--kind`
filters and a positive `--limit`; default to 20 text rows and indicate when
rows are omitted. Preserve the existing default JSON fields and oldest-first
ordering, applying filters and a limit to JSON only when requested.

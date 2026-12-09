# Show only active queue work

Add `agentq status --active` to show pending, blocked and running tasks in
both text and JSON. Reject combining it with `--status`. Text status should
include a one-line queue summary counting all tasks by status even when a
filter or limit hides rows. Do not mix the text summary into JSON.

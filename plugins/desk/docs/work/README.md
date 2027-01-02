# The rules for ready work

Each file here holds one rule of [`work`](../work.md): when a card, issue or pull request can get an agent, and in which order.

A new rule gets a file of its own here, its own function or list entry in [`work-ready.js`](../../mcp/src/runtime/work-ready.js), and its own test file, `tests/desk/mcp/__tests__/runtime/work_<rule>.test.js`. Paragraphs stay short. Git can then merge two changes to different rules in either order.

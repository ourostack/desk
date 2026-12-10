### Desk's browser is the default on every harness

The "Fix the tooling" rule in `interaction-style` now tells agents to use Desk's browser (`desk-web`) ahead of a host browser skill or extension, to use the harness extension only for the tap only a person can do, to drive up to that tap and poll the tab until it clears, and to file an unexpected `desk-web` block as a Desk bug instead of treating it as policy. It also states what `browser: "mine"` keeps (signed-in session cookies) and leaves out (saved passwords). Fixes the picks described in #2227 and the follow-ups to #2325.

# Offline release comparison for #4721

These are synthetic observations, not a release decision. `probe.mjs` directly calls each installed release's `pollDrains`, `ackWake` and `drainStatusLines` outside its test suite. An in-memory API supplies all issue, comment and claim data. The probe blocks network connections, DNS, fetch and subprocesses; it performs no dispatch. The two observers use the same synthetic account with different drain claim names, not separate GitHub accounts.

| Desk | Release commit | Plugin manifest SHA-256 |
|---|---|---|
| 3.2.1655 | `20553d7b6ec628ee85fa4e2f7421b769d432d276` | `4293b6eb3ff30f64d1742675cabbc29923e53ca9bb8c4aab12936932fdff5b36` |
| 3.2.1656 | `bcb711cc3874fc8cb73923252366ae328342a8b3` | `47ab50d3e20e08894e1ed9273ba78ff6c15810d766e18b871bfc630d352483d5` |

Both use Node v26.13.1 (engine requirement >=22.18.0), npm 11.20.0, lockfile SHA-256 `df2178bd04d51aade2b105ac9e110421f2da0eea87bd1166db5b12d8acf5e32a`, and separately installed lockfile dependencies (`npm ci --ignore-scripts`; SDK 1.32.3, gray-matter 4.0.3). This is not a test of the packaged bootstrap or shipped dependency pack. Each install ran with its own HOME, XDG directories, state, and scratch. The release clones were checked out at the commits above; 1655 is not a descendant of either fix.

`desk-1655.jsonl` and `desk-1656.jsonl` preserve the complete visible poll messages, events, status lines and errors returned by the standalone probe. Synthetic issue and session identifiers are not real. Each process exited 0 with empty stderr. SHA-256:

- `desk-1655.jsonl`: `0b026fd2569b2a4fa0a1fce06147f02cbaa303fd5af572fd861d0ef17ef74df6`
- `desk-1656.jsonl`: `94a2b8e1ee4ec0c03859a82a3fa9f1c43f612585af8302e5896cb4c08a458d31`
- `probe.mjs`: `ab16094e6c2ceadae8c947ec098eb494cc3a1cbfb7f77225b0fdf63201dccbbd`

## What the outputs show

- Timestamps, three repetitions per release: 1655 reports space-Z and space-UTC invalid and wakes only the ISO control at its due time. 1656 normalizes all three to ISO and wakes all three at the due time. The immediately following acknowledged poll has no further wake in either release. February 30 and a missing UTC suffix remain invalid in both. This does not test the original basket-watch or model-evaluation work of #4322.
- Handoff, three repetitions per observer per release: 1655 offers none of the ready synthetic cases in the three post-handoff polls; the second observer may receive ordinary comment-news wakes, which are not pickup offers. 1656 offers never-claimed #9 and released #8 after the timer removal, and offers released #7 and #8 on the next poll. The status shows #10, #11 and #12 held, #13 claimed, and #14 waiting. These are fixture numbers, not GitHub issues.
- In 1656 #8 is offered in each of three successive acknowledged polls and #7 in the latter two while neither is claimed. No one issue occurs twice in one wake, but repeated offers across polls are visible. A receipt acknowledges delivery, not a worker claim; no dispatch happened here. This does not prove or disprove duplicate workers. No such repeated offer appeared in the old suppressed scenario.
- A hold arriving before retry suppresses the previously unacknowledged #20 offer in 1656 and appears in status, 3/3. In 1655 there was no initial offer to retry. An edited old comment plus a later stop causes a full discussion read in both; 1656's status names the stop. This particular synthetic run did not induce a partial delta read or a concurrent edit race.
- This comparison does not address #4671's expired-claim conflict pickup. #4682 explicitly separates that from its handoff rule; #4684 remains separate.

## Repeat

Install the exact commits in distinct directories and restore each lockfile using `npm ci --ignore-scripts` in `plugins/desk/mcp`. Use Node 22.18 or newer. For each install, create new empty home, XDG and scratch directories, and invoke:

```
HOME=<separate-home> XDG_CONFIG_HOME=<separate-config> XDG_DATA_HOME=<separate-data> XDG_STATE_HOME=<separate-state> node probe.mjs <absolute-install> <empty-absolute-scratch> > result.jsonl
```

The program creates its own scenario subdirectories and fails if they already exist. `node verify.mjs` checks the saved observations, including the repeated release offers. The status strings are the installed `drainStatusLines` output, not output captured from a separate `drains status` process.

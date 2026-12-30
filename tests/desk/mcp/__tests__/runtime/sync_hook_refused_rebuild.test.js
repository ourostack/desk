// What Desk does when it can't rebuild the checkout a hook refused, so can't ask the hook again (#4247).

import { test } from "node:test"
import { staysUntilRebuilt } from "./_hook_refused.js"

test("a save stays here when Desk can't rebuild the checkout the hook refused it in, or can't reach the remote to ask", async () => {
  await staysUntilRebuilt([
    ["unlisted files", () => (args) => args.includes("ls-files") && args.includes("--directory"), "hook_refused"],
    ["no Git folder", () => (args) => args.includes("--path-format=absolute") && args.at(-1) === "--absolute-git-dir", "hook_refused"],
    ["a copy that is the desk itself", () => (args, desk) => args.includes("--path-format=absolute") && args.at(-1) === "--show-toplevel" && { status: 0, stdout: `${desk}\n`, stderr: "" }, "hook_refused"],
    ["the checkout's own files", () => (args) => args.includes("checkout-index") && args.includes("--all"), "hook_refused"],
    ["unlisted edits", () => (args) => args.includes("diff") && args.includes("--ignore-submodules") && !args.includes("--diff-filter=A"), "hook_refused"],
    ["every second copy", () => { let copies = 0; return (args) => args.includes("config") && args.includes("core.fsmonitor") && ++copies % 2 === 0 }, "hook_refused"],
    ["every third copy", () => { let copies = 0; return (args) => args.includes("config") && args.includes("core.fsmonitor") && ++copies % 3 === 0 }, "hook_refused"],
    ["remote gone", () => { let pushes = 0; return (args) => args.includes("push") && ++pushes > 1 }, "unreachable"],
  ])
})

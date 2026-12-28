# Browser roadmap

On October 25, 2026 Desk's browser became two choices, `fresh` and `mine`, run headless through the Playwright CLI (see the [Epoch 2 RFC, section 3.1](../../plugins/desk/docs/agentic-engineering-v2-rfc.md#31-effortless-browser-contract)). Each capability removed then is listed below with the problem it would solve if it comes back.

- **Visible browser window:** a site that refuses headless browsers, or a sign-in step the person must complete by hand, could open in a window that does not take focus.
- **Driving the person's open browser through the Playwright Extension:** an agent could use tabs and sign-ins that exist only in the running browser, without a copy, and the person could watch it work.
- **Native messaging helper and its per-platform binaries:** the extension could reach Desk without a connection token the person copies by hand.
- **Real-profile declaration (`desk.browser` in a plugin):** a plugin could choose which browser and which signed-in profile `mine` uses, for example a work profile instead of the last-used one.
- **Browser-context broker with leases and claims:** several agents could share one long-lived signed-in browser with each one limited to the tabs it owns.
- **Recovery loops and the launcher proxy:** a session could keep working through a browser crash or a slow first install without the agent opening a new browser.
- **Private contexts that survive a Desk restart:** an agent could reopen the same browser after its MCP server restarts instead of opening a new one.
- **Tab groups named after each agent:** the person could see which agent owns which tabs in their own browser.

## Non-goal: separate agent-owned profiles

Local Desk agents run as your **Copilot**, acting as you alongside you on your own work with your own browser identity. They use `mine` for background headless copies of your profile, your harness's live browser extension (`browser-use` on Copilot, Claude in Chrome on Claude Code) when acting inside your open browser, and `fresh` for clean signed-out runs. An agent with its own separate browser profile and separate identity is an **Autopilot**, outside Desk's local browser model. Desk does not add a third `managed` profile mode for local Copilot agents.

## Known gap

- **Windows exclusive cookie lock (`EBUSY`):** Chromium on Windows opens `Network\Cookies` with an exclusive sharing lock (`kLockProfileCookieDatabase`) while Edge or Chrome is running, so another process receives `EBUSY` on `open`. `mine` skips the locked cookie database on Windows, opens the headless copy so Windows work SSO (Entra/WAM) can still carry over, and reports `COOKIES_LOCKED` with sanitized diagnostics (`cookie_main / open / filesystem_error / EBUSY`). When a page asks to sign in inside that copy, `browser_command` attaches a `signIn` object (`reason: "cookies_locked"`) routing the agent to the harness's live browser extension inside the person's running browser.
- **Unavailable essential session files:** `mine` follows a linked `Local State`, profile folder or cookie file and copies what it points to, leaving out saved-password stores. When one of them can't be read, keeps changing while it's copied or isn't a regular file, it stops with `COPY_SOURCE_POLICY` and sanitized `role / stage / category / nativeCode` diagnostics, because the copy would not be signed in. Desk does not use administrator snapshots, read credential stores or modify the original profile to get around that.
- **Broader authenticated native output:** the owned producer reads the main document and its child frames, same-process and out-of-process (Stream's player and transcript, Teams' panes, Dev Box's remote desktop), each inside its `frame` node and scrubbed of every value typed anywhere in the tab, and acts on refs in any of them. A read is one DOMSnapshot capture, so a page that keeps changing still reads; a ref re-resolves to its own unchanged node when it is used, and only that ref is refused if its element changed. `screenshot [<ref>] [--full]` saves a PNG that blurs real secrets (password and one-time-code fields, token-looking values) and hides nothing else, since the page is the operator's own; when a closed shadow or a child frame can't be read, the reply still gives the picture and `blurNote` names the part where a secret may show. Closed-shadow handling and open-shadow actions still need their own mechanisms; unsupported scope refuses rather than reverting to raw CLI output. Native/browser-build/installed qualification remains separate from synthetic source tests ([#679](https://github.com/ourostack/desk/issues/679)). The [remote desktop guide](../../plugins/desk/docs/browser-remote-desktops.md) shows how to renew refs and drive a remote desktop's canvas.

## Out of scope

- **Cleaning up what older Desk versions left behind:** this change does not remove the native messaging host registrations, the browser extension, the running `desk-browser-messaging` helper, or the old folders under Desk's browser state folder (`native-owned`, `private`, `signed-in`, `launch-*`, `installs` and `output`). They do no harm but use disk space; removing them on upgrade is a separate job.

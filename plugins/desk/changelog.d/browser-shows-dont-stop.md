**Desk's browser says what a step can do to the person, then does it when asked again.**

- **GitHub sign-in and sign-out in `mine`:** the first request to sign out, to switch accounts and to sign in is each held back and explained, because it can sign the person out of their live browser. From the agent's next action on, that kind goes through for the rest of that browser.
- **Debugging and `HOME`:** debugging flags on a signed-in browser, and a Mac `HOME` with no keychain folder, are explained once before the browser opens. The same call again, sent after that reply, opens it.
- **Pictures:** a screenshot of a page Desk can't fully read is kept, and every such picture's `blurNote` names the part whose secrets may not be blurred. Pages with closed shadow roots can be read and acted on.
- **`fresh` commands:** every Playwright CLI command and option runs. `kill-all`, `attach` and `open --profile` first say that they reach other browsers, and the same command again runs.
- **Linked profile files:** `mine` opens when `Local State`, a cookie file or its folder is a link, and says which one and where it leads. It brings the newest sign-ins from beside the real cookie file, and never follows a link to saved passwords.

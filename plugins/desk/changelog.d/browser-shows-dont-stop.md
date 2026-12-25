**Desk's browser says what a step can do to the person, then does it when asked again.**

- **GitHub sign-in and sign-out in `mine`:** the first request that can sign the person out of their live browser is held back and explained, and the same command again goes ahead for the rest of that browser.
- **Debugging and `HOME`:** debugging flags on a signed-in browser, and a Mac `HOME` with no keychain folder, are explained once before the browser opens. The same call again opens it.
- **Pictures:** a screenshot of a page Desk can't fully read is kept, and `blurNote` names the part whose secrets may not be blurred. Pages with closed shadow roots can be read and acted on.
- **`fresh` commands:** every Playwright CLI command and option runs. `kill-all`, `attach` and `open --profile` first say that they reach other browsers, and the same command again runs.

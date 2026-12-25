**An agent using Desk's browser can now open the desktop app a page asks for.**

A page that tries to open an app, such as Zoom or Teams, is still held back, and its web option is still offered. The reply now also names `["open-app"]`, which opens the app on the person's screen, in their account. It works in `mine` and `fresh`, and `fresh` now says when a page tried. The reply names the kind of link and the site that asked. It never shows the link itself, which can hold a meeting passcode. A page can't run `["open-app"]`, and a link is dropped when its tab loads another page.

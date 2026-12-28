---
name: live-ui-iteration
description: Use when a person asks to see a screen, page, mock, design or prototype, even only to look at how it is today, or when you iterate on a UI with them, such as polishing a screen together or receiving their notes on how something looks, moves or feels.
---

# Live UI iteration

Iterate on a UI with the person watching it change, not by sending them screenshots. A screenshot is a round trip they have to open, judge and answer; a live page they already have open shows each edit in about a second, and their notes arrive while they look.

## Set up the loop

**Being asked to show something is the go to show it.** `using-desk`'s go is for building a design, not for showing one. When they ask for a first pass or a mock, start a private preview now and put its working address in this reply; don't ask for a go or promise a link for later. Make it in a copy, and leave their files alone until they approve it. If they've already told you to change the screen itself, change it; if they only want to see a screen that already exists, [show it as it is](#when-they-only-want-to-look). If they tell you to wait, wait: no preview, link or edit.

1. **Run a live mock where they already look.** Keep a hot-reload dev server running on made-up data (never their real data or account). Give each state a URL parameter, such as place, theme and chrome, so any state is one link away. The server must outlive your reply, with no timer that stops it. Note its process ID and port, and stop it when the review ends. This is the one exception to `using-superpowers-with-desk` "Lane processes end with their lane": a lane that ends first hands the server to its lead. If the app needs native chrome, add a dev-only stand-in so headless runs render the whole window. Open the URL in the panel beside their chat, or hand it to whoever holds their screen (a lead session opens it for a lane); each save then reaches their eyes without a message.
2. **Keep your own run apart from their view.** Run checks on a second server and daemon with their own ports and home. Drive it headless. Never open a window on the person's screen and never click or type in the view they are watching: a headless click once typed a stray "e" into someone's live page.
3. **Veil what isn't designed.** Cover states and widths nobody has designed with a "not designed yet" veil, so the person never judges a layout you haven't made. Fit by measurement, not breakpoints: put the veil below the narrowest designed width.
4. **Open each link yourself, then hand it over with how the loop works.** Load every state's URL headlessly and check the state it shows; if you could only fetch it, say so. If one fails, fix it, or say what failed and leave that link out. If they're on another device, give an address it can reach, or say the link opens only on this machine. Never send a placeholder such as `<live URL>`. In the same message as the working links, say which state each one opens, that each of their notes becomes one small edit that shows up on that page, and that every decision they make becomes a deterministic check that runs on every edit instead of something you re-inspect by eye. They can't rely on a loop they were never told about.

## When they only want to look

"Show me how it looks today" is answered by the page itself, running and unchanged, with a picture of each state they asked for beside its link.

- **The page.** If the version they mean is already online where they can open it, check that the address shows it and send that. Otherwise run their copy with its own dev server. Step 1's rules for the server hold here too: it outlives your reply with no timer, you note its process ID and port, a lane hands it to its lead, and it stops when they've finished looking. Open each link as in step 4. If a state has no link of its own, give the page's link and say how to reach that state.
- **The pictures.** Put them in the reply itself, where the person will see them; a file path they can't open isn't a picture. They show the screen at once, even on a phone that can't open the link. One browser tool failing doesn't mean there is no browser: look for an installed Chrome, Chromium or Firefox and run it headless. If you still can't take the pictures, send the links anyway and say what you tried.
- **As it is, flaws included.** Look at each picture before you send it. Retake a bad capture, but if the screen itself has a flaw, show it and point it out. Don't fix it, and don't add anything to their files.
- **What you showed.** Say which version it is (the live site, or their copy with its branch and any uncommitted edits) and that nothing was changed. Skip the part about notes and checks; they haven't asked for changes.

If the screen can't run as a page they can open, such as a native app's, send real captures of it (`visual-proof`). If neither works, say what stopped you.

## Run the loop

- **One note, one small edit, one-line reply.** Land each edit in under a minute and say in one line what changed. Never batch notes: a full stylesheet rewrite once dropped its own tail and brought back what the person had rejected.
- **Every decision becomes a check.** When the person decides something ("the gap is 12", "the header stays pinned"), write it as a deterministic check that runs on every edit, in the repository's own test or lint suite, or beside the copy until they approve the design. Run the suite after every edit, so nothing approved regresses. Never ask an agent to check by eye what a check can measure (`visual-proof`).
- **Critics judge taste only, in the background.** Start critic agents on the live result for what no check can judge (does it make sense, feel right, match the intent). They never block an edit, and what they find becomes a note you weigh like any other.
- **Believe their eye over your number.** Measure motion from the person's own recording: pull the frames with `ffmpeg` at full rate, track the region frame by frame and fit the curve. Where the measurement and their eye disagree, the eye wins and the number moves: a band measured 90% done by 400 ms still read "way too slow" at 500 ms.

## Ouro apps

For an app built on Ouro, the watch mode that reruns the checks on every edit, decisions recorded in `ouro-check.json` and the not-designed veil are in the "Live iteration" section of the [Ouro design-craft guide](https://ui.ouroboros.bot/docs/design-craft/). Follow it instead of rebuilding them.

## Red flags

| Thought | Reality |
|---|---|
| "I'll send a screenshot and ask what they think" | That is the round trip this skill removes. Give them the live URL. |
| "Say go and I'll start the preview" | They asked to see it, so they've said go. Start it and send the working link. |
| "I couldn't take the screenshots, so here are the files" | They asked to see the page. It runs without your browser: leave it running and send the link. |
| "I'll open the page for them" | Never open windows on their screen. Hand the URL to whoever holds their view. |
| "Several notes touch the same file, I'll do them together" | One note, one edit, one reply. Batches drop things and bring back rejected ones. |
| "I'll eyeball the spacing after each edit" | A decision about spacing is a check. Write it once. |
| "My measurement says it's fine" | If their eye disagrees, the eye wins. |

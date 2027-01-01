# my.ouro.bot

A private desk for anyone, inside the AI app they already have. Someone adds `https://my.ouro.bot/mcp` to the app, signs in with Apple or an emailed code, and gets a desk of their own: their assistant saves notes there and finds them in later chats. Only Claude has really been connected so far, and the front page tells people on other apps what to do. It needs no GitHub account and nobody sets it up by hand.

It is one Cloudflare Worker, separate from the gateway at `desk.ouro.bot`.

- **Sign-in** ([src/signin.js](src/signin.js)). `@cloudflare/workers-oauth-provider` is the sign-in an app talks to. Who the person is comes from Ouro's shared sign-in (Microsoft Entra). A sign-in is tied to the browser that started it and works once, and its result is sent only to Claude, ChatGPT, VS Code or an app on the person's own computer ([../src/auth/redirects.js](../src/auth/redirects.js), the list desk.ouro.bot uses too).
- **Tools** ([src/desk.actions.mts](src/desk.actions.mts), [src/tools.js](src/tools.js)). `desk_save`, `desk_search`, `space_share` and `desk_account`. After changing the declarations, run `npm run actions`.
- **Small changes** ([src/notes.js](src/notes.js)). `add`, `find` with `text`, and `status` change one part of a note as it is now, so they need no version and two people at once both count. The same change from the same person within ten minutes is taken for one whose answer was lost, unless it was undone since. When GitHub has newer text, waiting small changes are made to that. A note with a `status` line at its top is something to do; the task cards of the Desk plugin are read the same way and keep their own words.
- **Who and when.** The author of a save's commit is whoever saved, by the name others there know them by, and `saved` in `desk.js` keeps the last one for each note, read from the history. A commit made elsewhere counts too.
- **Who said it, about whom, for whom, until when** (`notes.js`). Top lines in the note, so they mean the same wherever it goes: `by`, `for`, `about`, `until`, `status`. Desk writes `by` itself in a note other people can read. `for` tells one person there: every search they make brings it up until it's done. What the Desk plugin left in `_inbox/` is told the same way.
- **How they like things.** A person's own `AGENTS.md` goes with every search they make, and nobody else can write it through Desk.
- **A desk** ([src/desk.js](src/desk.js)). One Durable Object for each account holds its notes, a word index and its whole Git repository. A save is a commit, and is called saved once Cloudflare Artifacts, which keeps the second copy, has it. A damaged, lost or rolled-back desk rebuilds itself from that copy, with any notes it hadn't sent yet on top. A desk on GitHub can fetch a missing folder again without replacing the saves made on it. If an unsent save loses its text, Desk uses the copy in search only if it matches the full Git object ID. Otherwise search names the affected note and version, and other saves go through. It stops naming it once the same text is saved again, or a week after a later change replaced it. While the text is missing, Desk looks for it every ten minutes at first and once a day in the end. Recovering the text later won't undo a newer edit or deletion. When a whole GitHub desk upgrades from index version 4, Desk compares the indexed versions with its local Git tree once and rereads only notes that differ. This catches edits an earlier repair could miss.
- **Shared spaces** ([src/spaces.js](src/spaces.js), [src/people.js](src/people.js)). A space is a desk of its own with a list of members, checked on every request. People invite and remove each other only on its page, so nothing written in a note can. An invitation works once, for a week. When the last member leaves, the space and its repository are erased.
- **The account page** ([src/account.js](src/account.js), [src/zip.js](src/zip.js)). Where someone downloads their desk with its Git history, adds another way to sign in or keeps only one, moves it to GitHub, signs out here or everywhere, or deletes the desk. Downloading, and whatever could cost them the desk, asks them to sign in once more. Deleting shuts it at once; the five-minute job then takes them out of their spaces, erases the desk and its repository, and lists their Ouro sign-ins in `leaving`.
- **Privacy and terms** ([src/policies.js](src/policies.js)). `/privacy` and `/terms`, linked from the foot of every page and beside the button that makes a desk. What they say has to stay true, so a change to what is kept, who gets it or how long changes them too.
- **Deleting Ouro sign-ins** ([src/leaving.js](src/leaving.js), [leaving.jsonc](leaving.jsonc)). A second Worker with no web address reads `leaving` every hour, so the one strangers reach can't delete anyone. It adds whoever signed in to Desk alone and has no desk. Two days after a desk is gone, or after that sign-in, which leaves time for Microsoft's list of sign-ins to catch up, it deletes the sign-in, unless that person has a desk again, is on `KEEP_PEOPLE`, holds a role, group or app, or has signed in to anything else from Ouro. It reads both of Microsoft's lists, because someone let straight in to an app with nothing to type can be missing from the usual one. Microsoft forgets sign-ins after a week, so the job keeps its own record. It leaves alone, and lists in `kept`, anyone older than that record or whoever left while Microsoft's list was missing sign-ins that must have happened. Look at each of those by hand: if they have no row in `ways_in` and nothing in Entra shows another use, delete the sign-in, then remove the row. Whoever the job deleted is in `removed` for 30 days, and then in none of its tables, and is put back if it turns out they need it.
- **On their own GitHub** ([src/move.js](src/move.js), [src/github.js](src/github.js)). From the account page someone can move their desk to an empty private repository of theirs, through the GitHub App in `GITHUB_APP`, which opens only the repositories they choose. Everything is pushed and compared before the desk switches, and then our repository is erased; the desk's store still holds a copy, history included, for Claude to search. The database says where each desk is. Desk reads the repository before each save, and at most once a minute for searches, so what they change there turns up here. The five-minute job also has each desk look there about every half hour with nobody asking ([src/catch-up.js](src/catch-up.js)), so that the first search after a while is quick and complete. With more than 600 such desks each waits longer. One that couldn't is tried again after ten minutes, once, and a desk nobody has used for two weeks is left alone. Saves that arrive while another is on its way go together in one push, each as its own commit. When saves follow one another for three seconds, the next ones wait for three quiet seconds, so that others can push. If Desk can't reach it, notes are still found, new ones wait, and the account page says what to do or takes the desk back. Shared spaces don't move. A repository over 50 MB is held in part: its folders and Markdown files as they are now, read from GitHub 400 notes at a time while the desk is already in use, and a search says how many it couldn't look in yet. A waiting save goes before the next request for notes GitHub refused. Its history and other files are never downloaded. So who changed a note last is known only for commits made since, a download has the notes without their history, and such a desk can't move back to us.
- **Private links** ([src/links.js](src/links.js)). `/mcp/<key>` opens a desk that several people keep in one GitHub repository, with no sign-in. Each link reaches `desks/<name>/`, which is that person's own, and `_shared/`. `desk.js` puts the place in every query, so nothing outside it is found, counted or named. Whoever can open the repository can read all of it. We add a link as a row in `links`, with the SHA-256 of its key, and deleting the row ends it at once.
- **A whole desk** ([src/links.js](src/links.js)). For someone who has the Desk plugin on their computers and signs in at desk.ouro.bot ([../cloudflare/sign-in.js](../cloudflare/sign-in.js)). They find, save and change every note and task card. What only the plugin does, the instructions name, so a chat says so and offers to save it as a task.
- **The outage check** ([check.mjs](check.mjs)). `node hosted/open/check.mjs` uses a made-up person's private link as an assistant does: it finds one note, changes it, and finds the change on GitHub. It says `OK`, `DOWN` or `UNREAD`, for an outage watch to run.
- **The sign-up check** ([sign-up-check.mjs](sign-up-check.mjs)). `node hosted/open/sign-up-check.mjs` signs up by email as someone new, in a real browser, and stops before an account is made. It says `OK`, `DOWN` or `UNREAD`, for an outage watch to run. [More below](#the-sign-up-check).
- **Accounts and counts** ([src/accounts.js](src/accounts.js), [migrations](migrations)). Counts are a day, a name and a number. No note or its title is ever stored there, and addresses are kept only as codes made with `KEY`. It does hold the names of shared spaces, and the names people choose to be seen by in them. It also holds when anyone last used Desk, without who, so that a deploy can wait for them.
- **News** ([src/news.js](src/news.js)). Every five minutes the Worker sends word of new milestones: the first people, then each doubling, failing saves, signing in that is down or that nobody finishes, deleted desks that were not erased in time, Ouro sign-ins left or kept after one, a daily limit reached, and the month's cost. Our own desks never count, except in one that hasn't reached its repository for over 20 minutes, and in the cost, signing in and what deleting leaves behind, which cover everyone.

`SIGN_UPS` decides who can make a desk: `ours` for the people in `OUR_PEOPLE`, `open` for everyone.

## Limits

Desk loads a GitHub repository in part when GitHub reports more than 50 MB or a download unpacks to more than 100 MB. It also switches to a partial load after two stops past 50 MB or 20 stops at any point. After five large stops or 23 stops in all, Desk explains why it can't open the repository and tries once a day. A successful load clears both counts.

When GitHub reports 50 MB or less, Desk tries a full load again once a day, when someone searches or opens the account page or the five-minute job looks there. If that turns out to be too much, the next try is a month later, or a day after the history on GitHub is rewritten. Desk waits until it has caught up and sent its saves. Searches don't wait for it. A new save interrupts that download. Moving back requires a full copy under 40 MB, leaving room for new saves.

Desk uses one alarm to read the remaining notes and send waiting saves. Looking up an unread note can bring that alarm forward, but never postpone it.

A desk or space that we keep holds 50 MB, history included. Versions of a large folder share the parts of its listing that haven't changed ([src/trees.js](src/trees.js)). A desk full of old listings makes room on its next save, before deciding whether it is full. A download still contains ordinary Git objects with the original commit IDs, so it can be larger than the store.

One network can make 20 new desks a day, and one person 20 new spaces a day and 20 in all, so a script can't fill storage that costs money every month.

At most 100 new people can sign up and 100 new desks can be made each day, across everyone (`NEW_A_DAY` in [src/accounts.js](src/accounts.js)). Days start at midnight UTC. Once either limit is reached, Microsoft turns newcomers away before it makes them a sign-in, with our words for when to come back. It asks [src/newcomers.js](src/newcomers.js) about each new person, and about nobody who has a sign-in, so people with a desk still get in. They can't add another way to sign in until there is room, and pressing **Add a way to sign in** says so. One network can bring 20 new people a day, so filling the day takes at least five. Someone who has a sign-in from another Ouro app but no desk is told on our own page. Slugger is told once a day for each limit ([src/news.js](src/news.js)).

The most that new people can add in a 31-day month, 3,100 of them:

| What | At most |
| --- | --- |
| Microsoft, about $0.03 for each person who signs in that month | about $93 |
| Keeping their desks, each filled to 50 MB | about $107 a month |
| Keeping their shared spaces too, each person's 20 filled to 50 MB | about $2,280 a month, desks included |

So a month at the limit costs at most about $2,370. What is kept goes on costing its share each month until it is erased, and the next month at the limit adds as much again. Microsoft charges again only for people who sign in that month. Looking at people's GitHub with nobody asking adds at most about $130 a month, for 100 desks every five minutes. Saving and searching cost extra and have no limit; Slugger hears when the month's estimate reaches $10, $25 and $50, and each doubling after that.

## Settings

| Name | Meaning |
| --- | --- |
| `SIGN_UPS`, `CALLBACKS`, `PUBLIC_URL` | Who can make a desk, the addresses a sign-in may be sent to (comma-separated), and this service's address. ChatGPT and the person's own computer are always allowed, whatever `CALLBACKS` says. |
| `ENTRA_URL`, `ENTRA_TENANT`, `ENTRA_CLIENT` | Ouro's sign-in. The `ouro-desk-open` app in each tenant is a public client that uses PKCE, so it has no secret. It asks for `openid profile email`, and its ID tokens carry the optional claim `auth_time`: only someone who signed in just now gets in, because Microsoft lets a browser it remembers straight through. |
| `ENTRA_NEWCOMERS` | The id of the app that `node newcomers.mjs app` makes. Microsoft's calls to `/newcomer` must name it. They are set up for `ouro-desk-open` alone, so no other Ouro app has this limit. |
| `GITHUB_URL`, `GITHUB_API`, `GITHUB_APP`, `GITHUB_CLIENT` | GitHub, and the App's address name and client ID. |
| `NEWS_URL` | Where news is posted. |
| `KEY` (secret) | Makes the codes for addresses and networks. It also signs our pages' one-hour sign-in and the invitations. Changing it forgets which addresses already have a desk, signs people out of our pages and cancels unused invitations. |
| `OUR_PEOPLE` (secret) | Our test people: addresses, or `@domain`, comma-separated. |
| `CHECK_ADDRESS` (secret) | The address our own sign-up check uses, so that Desk neither counts it nor lets it through. Without it Desk doesn't know the check, which then says `UNREAD` once Microsoft asks Desk about newcomers. |
| `CHECK_KEY` (secret) | Random, the same as `key` in the check's settings. With it the check asks whether Desk knows its address, and nobody else can. |
| `NEWS_SECRET` (secret) | Signs the news. |
| `GITHUB_SECRET`, `GITHUB_KEY` (secrets) | The App's client secret and private key. |

The Worker that deletes sign-ins has its own, in [leaving.jsonc](leaving.jsonc). `LEAVING_CLIENT` is the `ouro-desk-leaving` app in the tenant, which holds the Graph rights `User.DeleteRestore.All`, `Directory.Read.All` and `AuditLog.Read.All`; `LEAVING_SECRET` is its secret, and `KEEP_PEOPLE` lists the addresses, `@domains` or Microsoft user ids whose sign-in is never deleted. An Apple sign-in may have no address, so list its id. Apply the migrations before deploying either Worker, then deploy this one with `npx wrangler deploy --config leaving.jsonc`.

## Deploy

With the commit to deploy checked out, `npm run deploy` puts it live at my.ouro.bot and records the commit on GitHub. It asks [`connected.mjs`](../infra/connected.mjs) first, which needs `CLOUDFLARE_LOGS_TOKEN` besides the token that deploys, and it changes nothing while someone is connected or that can't be told. Run it again a few minutes later. It asks before the upload, so someone who starts something during those seconds can still be cut off. It can also say nobody when someone is there, if my.ouro.bot couldn't write down their use for half a minute while the rest of its database worked. When my.ouro.bot itself is down and that is why, `npx wrangler deploy` goes ahead without asking. So does the first deploy of a version that notes who uses it, because the check can't tell until one has been live for 17 minutes: apply the migrations, pick a quiet moment, then deploy. The [list of released fixes to try](../../.github/workflows/see-it-working.yml) reads that record, so a plain `npx wrangler deploy` leaves its fixes off the list. After one, run `npm run postdeploy`.

To start the newcomer limit in a tenant, on a Mac where `az` is signed in as its admin: run `node newcomers.mjs app`, put the id it prints in `ENTRA_NEWCOMERS`, deploy, then run `node newcomers.mjs on`. `node newcomers.mjs off` stops it: new sign-ins then have no daily limit, and new desks still stop at 100. Nobody can add another way to sign in on a day that reaches either limit. While `/newcomer` is down or takes over 2 seconds, newcomers get an error from Microsoft and no sign-in, so use `off` if that lasts.

## The sign-up check

Microsoft can turn every newcomer away while the rest of Desk works, and nothing on Desk's side sees it. So `node hosted/open/sign-up-check.mjs` signs up by email the way a newcomer does: from Desk's own sign-in address, through Microsoft's page and the emailed code, to Desk's answer about whether there is room. Desk knows the check by its address, does the same database work as for anyone, and turns it away, so no account is made and nothing is counted. It doesn't try signing up with Apple, making the account, or making the desk.

It needs a computer with Google Chrome, `playwright-core` and `~/.ouro/sign-up-check/settings.json`:

- `address`: a mailbox nobody else knows of, the same as the Worker's `CHECK_ADDRESS`. The check stops before an account is made. If Microsoft is set up to ask Desk and doesn't, though, the code makes one, which stays until you delete it (see `account-made`).
- `key`: the same as the Worker's `CHECK_KEY`.
- `letters`: a command that prints that mailbox's letters since the ISO time it's given, newest first, as `[{ receivedAt, sender, subject, text }]`, and fails when it can't look.
- `az`: how to run `az` where it's signed in to the tenant, such as `ssh other-computer az`. Leave it out when that's here. The check only reads the sign-in settings.

`az` there can usually change the tenant too, so run a copy of a commit you've read, never whatever is on main.

| Line | What it means and what to do |
| --- | --- |
| `OK someone new can sign up` | Microsoft took the code and Desk has room. |
| `OK it only got as far as the emailed code` | Entering the code could make an account: Microsoft isn't set up to ask Desk about newcomers, or its setup changed minutes ago. The line says which. |
| `DOWN microsoft-error`, `DOWN stuck` | Newcomers see an error on Microsoft's page, or one that goes no further. `stuck` can also mean Microsoft changed its page and the check has to learn it. If it comes after the code, `node newcomers.mjs off` lets them in without the daily limit. |
| `DOWN question-half-set-up` | Microsoft has only part of what `newcomers.mjs on` sets up. Run `node newcomers.mjs off`, then `on`. |
| `DOWN desk-refuses-newcomers`, `DOWN desk-error`, `DOWN desk-not-reached` | Desk's own side failed. Look at the Worker's log and its database. |
| `DOWN no-code` | Microsoft's code didn't arrive within 20 minutes, though the mailbox could be read. The first look says so after 10. |
| `DOWN code-refused` | Microsoft refused the code it had just sent. |
| `DOWN full-today` | Today's places are gone, so newcomers are told to come back tomorrow. Look at whether today's newcomers are people. |
| `DOWN sign-ups-closed` | `SIGN_UPS` lets only our own people make a desk. |
| `DOWN account-made` | Microsoft made an account without asking Desk, so there is no daily limit. The line names the address. Delete that one user in Entra, run `node newcomers.mjs off` and then `on`, and then `node sign-up-check.mjs again`. Until then the check tries nothing more. It's `UNREAD account-made` when Microsoft's setup changed during that look or couldn't be read. |
| `UNREAD` | This computer couldn't tell, and the line says why. |

Each look is one sign-up, and a second look a minute later is what confirms a failure, so tell somebody after two `DOWN` lines in a row. With 15 minutes between looks that comes within the hour, unless the codes that do arrive take over 10 minutes. After two `DOWN` lines, or three `UNREAD` ones that each used up a code, the check repeats its line for 20 minutes before it signs up again. After a failure it says `OK` once two tries in a row pass, and after one that came later than the code, only once they get past it. A look can take up to 50 minutes. Its lines say how sign-up is set up, so keep them private.

## Tests

`npm ci` in `hosted`, `plugins/desk/mcp` and here, then `npm test` here. The tests run the real Worker in Cloudflare's local simulator with a made-up sign-in and a made-up GitHub. The sign-up checks use Google Chrome.

Keep each test file under five minutes. Time one with `node --test --test-reporter=tap test/catch-up.test.js` and read the final `duration_ms`, which includes setup and shutdown. For a waiting save, `retry` in `test/alarms.js` checks that the desk scheduled an alarm within a minute and brings it forward in the simulator. `indexed` waits for the alarm to finish indexing without a search doing the work. Tests of the one-minute search cache itself still use elapsed time.

`node --test --test-concurrency=1 --test-name-pattern="^fifty saves" test/github.test.js test/repo.test.js` times a burst of 50 saves before and after moving to the local GitHub stand-in. It checks each answer against search and Git history. The time is local, not a prediction for Cloudflare. The repository test counts object reads instead of putting a clock limit on CI.

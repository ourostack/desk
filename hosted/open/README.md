# my.ouro.bot

A private desk for anyone, inside the Claude they already have. Someone adds `https://my.ouro.bot/mcp` to Claude, signs in with Apple or an emailed code, and gets a desk of their own: Claude saves notes there and finds them in later chats. It needs no GitHub account and nobody sets it up by hand.

It is one Cloudflare Worker, separate from the gateway at `desk.ouro.bot`.

- **Sign-in** ([src/signin.js](src/signin.js)). `@cloudflare/workers-oauth-provider` is the sign-in Claude talks to. Who the person is comes from Ouro's shared sign-in (Microsoft Entra). A sign-in is tied to the browser that started it and works once, and its result is sent only to an address in `CALLBACKS`.
- **Tools** ([src/desk.actions.mts](src/desk.actions.mts), [src/tools.js](src/tools.js)). `desk_save` and `desk_search`. After changing the declarations, run `npm run actions`.
- **A desk** ([src/desk.js](src/desk.js)). One Durable Object for each account holds its notes, a word index and its whole Git repository. A save is a commit, and is called saved once Cloudflare Artifacts, which keeps the second copy, has it. A damaged, lost or rolled-back desk rebuilds itself from that copy, with any notes it hadn't sent yet on top.
- **Accounts and counts** ([src/accounts.js](src/accounts.js), [migrations](migrations)). Counts are a day, a name and a number. No note, title or address is ever stored there, and addresses are kept only as codes made with `KEY`.
- **News** ([src/news.js](src/news.js)). Every five minutes the Worker sends word of new milestones: the first people, then each doubling, failing saves, and the month's cost. Our own test people never count, except in the cost, which covers everything.

`SIGN_UPS` decides who can make a desk: `ours` for the people in `OUR_PEOPLE`, `open` for everyone.

## Settings

| Name | Meaning |
| --- | --- |
| `SIGN_UPS`, `CALLBACKS`, `PUBLIC_URL` | Who can make a desk, the addresses Claude may receive a sign-in at (space-separated), and this service's address. |
| `ENTRA_URL`, `ENTRA_TENANT`, `ENTRA_CLIENT` | Ouro's sign-in. The `ouro-desk-open` app in each tenant is a public client that uses PKCE, so it has no secret. It asks for `openid profile email`. |
| `NEWS_URL` | Where news is posted. |
| `KEY` (secret) | Makes the codes for addresses and networks. Changing it forgets which addresses already have a desk. |
| `OUR_PEOPLE` (secret) | Our test people: addresses, or `@domain`, comma-separated. |
| `NEWS_SECRET` (secret) | Signs the news. |

## Tests

`npm ci` in `hosted` and here, then `npm test`. The tests run the real Worker in Cloudflare's local simulator with a made-up sign-in.

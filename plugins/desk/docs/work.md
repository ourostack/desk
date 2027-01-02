# Ready work gets an agent by itself

`work` opens a fresh agent for every card that can go on, every open issue no card has, and every one of your own pull requests that stopped moving, while the machine has room. When an agent ends or is killed, its work is ready again, and the next one finds what it saved. Two machines can run it on the same desk: Git lets one of them have each card.

```sh
node <desk>/plugins/desk/mcp/src/runtime/run.mjs work ready --config <file> [--json]
node <desk>/plugins/desk/mcp/src/runtime/run.mjs work serve --config <file>
node <desk>/plugins/desk/mcp/src/runtime/run.mjs work run <id> --config <file> [-- <command>]
```

- **`ready`** prints what an agent could start on now, in order, and what everything else waits for. It starts nothing. When GitHub couldn't be read, it says so beside the count and exits with 1, because there may be more.
- **`serve`** opens the agents. Keep it running with launchd, systemd or whatever keeps services up on that machine: it ends when Desk or its config changes, so that the new version starts. Agents keep working meanwhile (under systemd only with `KillMode=process`), and one that ends while `serve` is away tells the next one how it went, if that one is there within a minute. One whose worker got a stop signal doesn't wait for it.
- **`run`** is one agent on one card, issue or pull request. With `--` and your own command it keeps other machines off that work while the command runs.

An `<id>` is `<desk>/<track>/<slug>`, or `<owner>/<repo>#<number>`.

## The config

A JSON file on each machine:

```json
{
  "host": "oak",
  "desks": [{ "name": "home", "repo": "https://github.com/example/desk.git", "branch": "main", "local": "~/desk" }],
  "issues": "org:example -repo:example/archive",
  "claims": "refs/ouro-claims/",
  "watch": ["~/desk/.git/logs/HEAD"],
  "room": ["sh", "/opt/room.sh"],
  "agent": ["copilot", "--yolo", "--no-ask-user", "-p", "{brief}"],
  "claim": ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}"],
  "takeOver": ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}", "--take-over", "{why}", "--from", "{holder}"],
  "holder": ["gh", "ouro-pr", "status", "{issue}"]
}
```

| Key | What it is |
|---|---|
| `host` | This machine's name. Each machine needs its own. |
| `desks` | The desks whose cards count, read as published. `local` is that desk's folder on this machine. With it, an agent's work is free for the next one only after what it saved last is published. |
| `issues` | A GitHub search. Its open issues count, and so do your own open pull requests in it. Left out: cards only. |
| `claims` | Where claims are kept in the issue's own repository, as a ref that ends with its number. A claim holds the issue or pull request for two hours. A claim that says `Waiting for` and `Look again by:` lasts until two hours after that time. On a card, only the step that has it waits. A claim by the card's own earlier worker lets it go on. `ready` says who holds it and until when. `run` checks again before starting an agent. If the claim can't be read, that step waits. Left out: only claims your own account wrote as comments count. |
| `turn` | `{ "label": "agent-idea", "every": 20 }` gives open issues with that label [one start in twenty](#small-ideas-get-a-turn), which is also what you get without `every`. Left out: no label gets a turn of its own. |
| `watch` | Files that change when there may be something new. `serve` also looks every ten minutes. |
| `room` | A command that exits with 0 while one more agent fits. Left out: always. |
| `agent` | The agent. Keep `{brief}` as one argument. It tells the agent to read a private file in its working folder in full before doing anything else. The file contains [what every worker is told](../mcp/src/runtime/work-brief.md) and your `brief` file. |
| `brief` | A file with what else your agents should know. |
| `open` | A command that opens a terminal, with `{title}` (the `card-…` folder name) and `{command}`. Left out: agents run in the background and write to `card-….log` in Desk's state folder, under `work`. |
| `claim`, `takeOver` | How an agent claims an issue or pull request on GitHub, and takes it over from an earlier agent that ended. Without `takeOver`, the next agent waits until the earlier claim has lapsed. |
| `release` | How to give back a claim when the issue no longer needs an agent, or [its agent has ended](#when-an-agent-is-ended). With `gh ouro-pr claim`, `run` uses `gh ouro-pr release` as the same worker automatically. For a custom claim command, give its counterpart here, with `{issue}` and `{worker}`, and `{why}` if it takes a reason. It must release only that worker's claim. |
| `holder` | A command that says who has the claim on an issue or pull request, in the words of `gh ouro-pr status`. With it and `claim`, a replaced agent is stopped and its pushes are refused on a machine without desks too. |
| `reach` | An address that answers whenever GitHub can be reached, for a machine without desks where an agent [can't be paused](#when-an-agent-is-ended). Left out: `https://api.github.com/`. Behind a proxy or a company's own certificate, set `NODE_USE_ENV_PROXY=1` or `NODE_USE_SYSTEM_CA=1` for `work`, which needs Node 22.21 or 24.6 or newer. |

These times can be set too, in seconds: `debounceSeconds` (5, from an event to the look), `settleSeconds` (60, from an agent's start to asking for room again), `roomRetrySeconds` (30), `heartbeatSeconds` (180, how often an agent's machine shows it's there), `staleSeconds` (600, how long another machine waits before it takes over), `retrySeconds` (60) and `retryMaxSeconds` (3600, the first and longest wait for work whose agent got no further), `githubSeconds` (120, how long GitHub's lists of issues and pull requests are used before they're asked for again, which a refused one waits for), `startSeconds` (60, how long a worker may take to report after it was opened) `silentSeconds` (7200, how long an agent may print nothing), `savedSeconds` (180, how long to wait for an ended agent's last save to be published), `undecidedSeconds` (25, how long GitHub is asked again about pull requests it hasn't checked for a conflict yet) and `unsureSeconds` (60, how long an agent that can't be paused goes on after a sleep while GitHub can be reached and nobody can tell whose work it is).

## What it asks GitHub

GitHub's hourly allowance is shared by everything that uses the same account, so `serve` and `ready` read only what they have to. Each time they list all open issues of the search, but read in full only those that changed since this machine last did, or that it last read a day ago. The rest come from `issues.json` in Desk's state folder, under `work`. It can be deleted at any time: the next look then reads every issue in full once.

A read can take minutes. `serve` goes on opening agents from the list it has meanwhile, and takes the new one once all of it is there. Only when it starts, without a list, does it wait for the first read. When GitHub's lists can't be read, or something else is missing for the first time, it keeps the list it had, says so, and reads again after `githubSeconds`.

Each time a pull request's base branch moves, GitHub checks again whether it has a conflict, and for some seconds it can't tell. `ready`, `serve` and `run` ask again about those pull requests only, every five seconds for up to `undecidedSeconds`. When GitHub still can't tell, `ready` says so, and a pull request that would otherwise merge by itself, or be merged by its maintainers, waits. After half an hour of looks at most ten minutes apart it counts as stopped, so that somebody looks. Since when is kept in `undecided.json`, in the same folder.

## What is ready

A card with status `processing` or `validating` is ready when one of its open steps, or its next step when it has no steps or all of them are settled, can be done now. Write `Waits for` as a sentence of its own anywhere in the step's evidence or the next step. For example, `Built. Waits for owner/repo#12 to merge. Test the release.` leaves #12 for somebody else. A mention like `Row 21 waits for group 18` sets no wait.

- `Waits for owner/repo#12 to merge`, `to close`, or `to be released in v2-*`
- `Waits for https://github.com/owner/repo/actions/runs/34` ends when the run finishes. If GitHub cancelled it, Desk follows the next run of the same workflow, event and branch, repeating through cancellations. A cancellation with no such run ends the wait.
- `Waits for 2027-01-05`
- several waits, in separate sentences or joined by `and` or a comma, end when all are over. You can repeat `Waits for` after the join.
- `Waits for owner/repo#12. Look again by: 2027-01-05T10:00Z`, which ends with whichever comes first
- `Look again by: 2027-01-05T10:00Z`

Put `Look again by:` at the end. It sets a deadline for all the waits. A note in brackets may follow each wait: `Waits for owner/repo#12 to merge (the API) and 2027-01-05 (the shop opens)`. Put conditions, times and next actions outside the brackets: a note that may hold one, or that names another issue, link or date, makes the wait unreadable.

For a `blocked` step, put the wait in `reason`. When a step already has a reason, `task_update` keeps separate `evidence` as history, not as a new wait.

A link to a pull request comment, discussion thread or review is a citation. It doesn't change the step's state or give an agent that pull request to work on. To track delivery, link to the pull request itself, its files or its commits. An explicit `Waits for` still counts.

Mentioning a pull request in the next step or in a step that isn't `in review` leaves it in line for an agent if it stops. A card keeps pull requests on its own branch and those it has `in review`, even while paused. If a review names several pull requests, one it explicitly waits for is a prerequisite and stays in line. To wait without taking a pull request, use `Waits for owner/repo#12 to merge` without naming it as review evidence too.

A draft waits for the steps it depends on, unless one of them waits for that draft or a `Look again by:` has passed. Another pull request on the same step can still need work.

A GitHub cloud agent's draft, on a `copilot/` branch, is one job with the open issues its prompt says it's for (`> This is for <issue links>`), though GitHub links none of them. They wait for two hours after its last push, because the cloud agent may still be at work.

A pull request that was closed without merging ends its wait too, and `ready` says so, because somebody has to find what replaced it. A step `in review` waits until its pull request is merged or stops: a conflict, a failed check, an open review comment, or nothing set to merge it. A wait for that pull request ends the same way when it's the card's or issue's own: on its branch, one GitHub links to the issue, or the only one that a step `in review` names outside its `Waits for` sentences. With auto-merge on, only a required check can stop it by failing.

With read or triage access, you can't turn on auto-merge, so `work` waits for the maintainers instead. Conflicts, failed checks and open review comments still need work. So do drafts and reviews requesting changes. A request stops counting when it's withdrawn or you push or comment. `work` doesn't act on ordinary comments from maintainers.

A `blocked` step waits for whoever unblocks it, unless it names a wait as above or was handed to a card that has ended. A `merged` step is ready, because somebody has to see it released, unless it names a wait as above, or every step that depends on it does: then the card waits for that. A step called `tell-the-person` is for whoever talks to that person, so a card with nothing else left waits.

An issue waits while it's labelled `blocked`, or `waiting` until the `Look again by:` in its text or comments. Without one, a line of its own there counts, such as `Waits for owner/repo#12 to merge`, and the newest comes first. A newer line like that also replaces an older `Waits for` together with its `Look again by:`, and a `Look again by:` that had passed when the line was written. When Desk can read neither, it waits until the label is gone. A stopped pull request without an issue waits the same way while it's labelled `waiting`, but only for something Desk can read. Once its own pull request, set to merge by itself, has a conflict or failed a required check, a wait for that pull request or for a run of its newest commit is over, even while the run's other jobs go on. A wait in which Desk can read only a time ends early too when that pull request has a conflict, or when its required check failed after the comment with the time was last changed. A pull request the merge queue dropped counts as set to merge until its next commit, unless it's a draft, because GitHub turns auto-merge off when it leaves the queue. A check that failed in the queue counts too, even when the pull request's own checks are green. An assigned issue, or a pull request of yours that no card names, is left alone for two hours after the last push or comment that wasn't a bot's. With `claims` in the config, somebody's claim on an issue or on its pull request holds both for two hours. A reopened issue counts as new from the moment it was reopened, here and in the order.

Cards somebody asked for come first: those with an open item under `## Asked for`, or with `initiated_by: operator`. So do issues labelled `asked-for`: whoever files an issue because a person asked for it sets that label, and a card that has the issue takes its place. The newest ask leads, by the date on an open item or the last dated line above it, such as `- **28 December 2026, 7:38pm, Robin:** "..."` (in this machine's own time, unless it says `Z` or `UTC`), and otherwise by when the card was made. An issue counts from when it was made or last reopened. Asks with the same date take turns: the one that changed longest ago goes first, by what was last published in the card's folder, or on the issue and its pull request, or by when its last agent on this machine ended if that is later. Anybody's edit counts, and an agent on another machine counts once it has published something. An issue, pull request or card that an asked-for card waits for takes its place, and so does a card that one of its open steps points to with `task:<track>/<slug>`. When that pull request fixes issues, the oldest of them that can be done takes the place. That goes on from card to card, whether the place comes from the card's own ask or from its issue, and a paused card passes nothing on. Before all of them goes an open issue labelled `fixes-main`, asked for or not, or the card that has it once its step for it can be done now, because a red main or a release nobody can install stops everybody. So whatever files such an issue by itself sets that label. What a bot says on an issue doesn't count as progress on it, so one that reports the same failure every hour still waits longer after each try that got no further. Between those and what was asked for goes [what is hurting somebody](#whats-hurting-somebody-goes-first). After the asks come issues whose `Look again by:` has passed, because a look is quick, then issues labelled `priority` and cards that have one, then finished pull requests that only have a conflict, by themselves or for their issue, then issues labelled `bug` and those without any label, which nobody has sorted yet, then other issues and stopped pull requests, then the other cards. A pull request with a conflict counts as finished when it isn't a draft, is set to merge or was in the merge queue since its last commit, and has no open review comment, no label `blocked`, `waiting` or `on-hold`, and no `Look again by:` that a person wrote since that commit. Issues go newest first. Work whose agent was killed or told to stop goes first in its group, because it is half done, and work whose last agent got no further goes last. Among what was asked for, what somebody has begun takes turns with what nobody has: one agent for the first, then one for the second. So neither keeps the other waiting, however much of it there is. Begun means that its pull request stopped, that what it waited for, or its date, has come, that a step is `in review` or `merged`, or that it has a saved branch. Of what was begun, whatever changed longest ago goes first: by what was last published in the card's folder, or on its pull request or an issue that `issues` in the config finds, or by when its last agent on this machine ended if that is later. So work that keeps coming back with nothing to do goes behind the rest each time. A card that also has a step nobody has begun stands in both lines, so something new asked on an old card starts as soon as any new ask. So does one with a step `in progress`, or with every step settled, and work with a saved branch, unless something else shows that it was begun. An agent that had nothing to do doesn't use up a turn for its line. Each machine keeps its own turns, and what was begun goes first when `serve` starts and in what `ready` prints. Work whose agents were cut off twice in a row or more waits `retrySeconds` first, twice as long each time.

### What's hurting somebody goes first

`work` can't judge a text, so whoever files the issue says it, on a line of its own:

- `Hurt: 2027-01-01, somebody got the same text twice` when a real person got something wrong, late or too much, and it can happen again.
- `Hurt: 2027-01-01, can't be undone: a file lost everything below a table, in a try` when somebody's own content is lost without a word, or a message or a way in reaches somebody who shouldn't have it. Having seen it in a real try is enough.

The day is when it was last seen. Write the line only when that was in the past two days; then it stays until the issue is fixed or it can't happen any more. Say who got what without naming anybody. What can't be undone goes first, then the newest day. An issue without a day, or with one that hasn't come yet, keeps its usual place.

Anybody can write on a public issue, so the line counts only when an owner, member or collaborator of the repository wrote the issue or comment it's in. For somebody else's issue, put it in a comment. `work` reads the newest 30 comments. Whoever gets the issue checks the line first. If it isn't true, they take it off and say so. If it is, they add the label `priority` where the repository has one, because ourostack's merge queue puts a pull request first by that label and doesn't read this line.

A card goes there too while a step it can do now names such an issue, and the issue itself isn't offered then, unless a card that was asked for waits for it: then it comes later, in that card's place. What a step that names one waits for goes there as well.

A step with `task:<track>/<slug>` in its evidence is in that card's hands: it waits until that card is finished, and so does every step that depends on it. The card's other steps go on. A `blocked` step with nothing but that link is ready once the other card is finished, cancelled or gone, because somebody has to settle it. A card with `depends_on` or `blocked_by` in its frontmatter waits as a whole.

An issue named in an unfinished step of a `processing` or `validating` card belongs to that card and gets no agent of its own. On a card without steps, or with every step settled, the next step counts the same way. An issue that any step of the card waits for stays ready, even if another of its steps names it, unless the waiting step depends on that other step. So does one whose open pull request the step waits for, and one that an asked-for card waits for stays ready though another card's step names it.

Before starting an agent, `run` reads the published card again. For an issue it reads the issue, its labels, comments and what it waits for again after claiming it. If another machine renewed the wait, the issue is closed or GitHub can't be read, `run` starts no agent and gives back the claim. If it can't give it back, it says so and names the worker. Work with nothing to do waits until `serve` has read GitHub again, or until its card changes. So does an issue or pull request that another machine's agent has had since `serve` last read GitHub. Your own command after `--` still runs without this check.

Link unfinished work on the issue as `https://github.com/owner/repo/tree/branch`. An issue with saved work goes first in its group alongside work whose agent was cut off. `ready` checks the issue text and comments for branches in that repository. Only branches with commits the default branch lacks and no open pull request count. `run` checks again before telling the agent which branches to inspect.

Work whose last agent got no further still goes last in its group, except what people asked for and somebody has begun: that keeps its turns. After two tries in a row that changed nothing the agent is told that too, so that it first finds out why.

`serve` keeps the card's name and the reason for starting off the command line. In `open` and in an `agent` command with `{brief}`, `{id}` gives the `card-…` folder name too. If an agent takes only `{id}`, it gets the instruction to read the brief for a card and the usual `owner/repo#number` for an issue or pull request.

The brief names the work. Each run gets its own file, readable only by your user, which goes with the [folder of finished work](#folders-of-finished-work). Keep checkouts inside that folder: `work` won't put a brief in a Git checkout. When starting `run` by hand, remember that arguments you supply, including the id and `--reason`, are visible on the command line.

## Small ideas get a turn

Something small that an agent thought of and nobody asked for would wait behind nearly all other work, and more of that keeps coming. Labelling it `asked-for` would move it, but then that label no longer says that a person asked. So give such issues a label of their own and name it in `turn`. With `every` at 20, one start in twenty goes to them, the oldest first, counted from when an issue was made or last reopened. One that was refused, or whose last agent got no further, lets those that were there by then go first.

- Only agents that really started count, and the count is kept in `turn.json` in Desk's state folder, under `work`, so it goes on after a restart. Each machine counts its own, and not what you start by hand with `run`.
- When none of these issues can be done, the start goes to the next in line, and the turn stays due.
- An idea that is refused uses up no turn. Other work gets a start before the next idea is tried, so nothing waits for more than one idea at a time, not even what may fix a red main.
- An issue with the label also keeps its usual place in the order, and an agent that starts on it from there counts as its turn.

`ready` shows the next idea where its turn comes.

## Stop everything

Publish a file `_meta/work-stopped.md` on the desk, with who said stop, when, and their words. Every machine that has the desk in its config then opens nothing, `ready` shows everything as waiting with those words, and running agents are told to stop, with a minute to push their branch. Take the file away and the work is ready again. Make one only when a person said stop. To stop one card, set that card's status. An issue it names may then get an agent of its own, so label that issue `blocked` if it must stop too.

## When an agent is ended

An agent is told to stay with its own pull request until it has merged, and to fix what stops it on the way. Until then it keeps its work, and the memory it uses counts in `room`.

`run` ends its agent when the published card is no longer `processing` or `validating`, when something new is asked on it, when everything is stopped, when another machine has taken over, or after two hours without output (`silentSeconds`). If `run` itself is killed, its agent ends with it. If the machine can't reach the desk's repository, the agent is paused before another machine could start, and goes on once it can. On Windows an agent can't be paused, and it outlives a killed `run`.

When the agent on an issue or pull request ends by itself, `run` gives its claim back with `release`, so that anybody else can go on at once, for example when the pull request conflicts again. The release names the machine and the `card-…` folder, where the next worker on that machine goes on. `run` keeps the claim, and its output says why, when:

- the claim says `Waiting for` and `Look again by:`, or another worker has it by now
- something the agent started may still be at work: it holds the agent's output or, except on Windows, still works in the folder ten seconds later
- the folder has something that is nowhere else, by the same rules as for [folders of finished work](#folders-of-finished-work)
- GitHub, the folder or one of its remotes can't be read
- you gave your own command after `--`

A claim it keeps lapses as usual. So does the claim of an agent that was ended or killed.

A machine without desks asks `holder` instead who has the claim: as soon as it wakes up from a sleep of more than 30 seconds, and otherwise every `staleSeconds`. When another worker has it, or nobody, the agent is ended at once. One whose claim lapsed goes on while nobody else took it, and so does one whose issue or pull request was closed while the machine was awake, because its own work may have closed it. After a sleep nobody can tell whose work that was, so then it's ended. While GitHub can't be read, an agent that can be paused isn't ended, and after a sleep `run` asks again every 5 seconds.

Once `run` notices that the machine slept, within about a second, the agent is paused until the answer is there. On Windows it can't be, so there a replaced agent can still act for about a second until `run` notices, plus the time `holder` takes (about 10 seconds for `gh ouro-pr status`), plus the moment Windows takes to end it, and longer while GitHub can't be read. Its pushes are refused all that time. Without a connection it goes on, because it can do nothing on GitHub then. Once GitHub could be reached for `unsureSeconds` in all and `holder` still couldn't say whose the work is, for example because the hour's allowance is used up, the agent is ended. Its folder and commits stay, and the log says that nobody could tell.

## Folders of finished work

Each piece of work has a folder of its own, `card-…` in Desk's state folder under `work`, where its agents put their checkouts. After a look, `serve` removes the folders of finished work: the card is done or cancelled, or the issue or pull request is closed or merged, whoever finished it. Work that waits keeps its folder.

A folder stays while a process works in it, and while a repository in it has something that is nowhere else: uncommitted or stashed changes, a rebase or merge that stopped halfway, commits that are on none of its remotes, or a worktree outside the folder. `serve` says once why it kept one, and looks again about every ten minutes. It asks the remote itself. Commits that are in a pull request on GitHub count as being there, also when their branch is gone. Files that are in no repository, or that Git ignores, go with the folder.

Folders from before Desk noted which work they belong to stay until that work gets an agent again.

## When a replaced agent wakes up

A machine that slept longer than `staleSeconds` can wake up with an agent whose work another machine has taken over. No `git push` of that agent changes a branch any more, also one it was in the middle of, and also with `--force`. Before each push of an agent, Git runs a check that notes the branch on the desk and looks whether the work is still that agent's. Before the next agent opens, `run` puts an empty commit on every noted branch, so Git refuses a push that was on its way. If it can't put one there, no agent opens, and the log says which branch it is and how to take its note away.

For an issue or pull request, with `claim` and `holder` in the config, the claim decides instead, and the notes are in the issue's own repository. A note there has the branch's name and nothing else, because that repository may be public. So a machine without a desk needs only `"desks": []`, `claim` and `holder` for this, and a Git that can push to GitHub over HTTPS (`gh auth setup-git` sees to that), and every machine that takes the same issues needs `holder` too. Without `holder`, a machine without desks checks nothing. A claim that lapsed is still the agent's until somebody else takes it, so an agent that slept and wasn't replaced goes on. Without desks, a machine can tell only of its own agents that they're gone. When `run` has seen its agent end, or couldn't open one, it notes that, and the next one on that machine takes the claim over at once with `takeOver`. Every other claim has to lapse first: another machine's, and also this machine's own when `run` was killed or when something its agent started still held its output.

A refused push says which it was: another worker has the work, and who, or nobody has it, or it couldn't be seen. The last one isn't a loss: the agent can push again once the machine is online. `pushes.log`, in Desk's state folder under `work`, keeps each refusal with its time and branch.

- This needs Git 2.54 or newer. With an older one, `run` starts no agent and says so. It changes no Git settings: the check is only in the agent's environment.
- It puts no commit on a repository's default branch, and none in a folder that is gone. A branch that was merged or deleted isn't made again, unless the agent's only push there was the one that made it: that push may still be on its way. A push to the default branch that was already on its way can still get through.
- Pushes to the desks aren't held back, and neither are pushes to a folder on the machine itself, such as a test's own repository, unless the desk is kept in a folder too.
- When the claim decides, a push to another repository than the issue's is checked but not noted, because that repository may be private. One that was already on its way there can still get through. So can one to any branch when somebody takes the issue over by hand, without `work run`. A closed issue has no claim, so an agent whose pull request closed its issue can't push any more for it.
- Anything that isn't a Git push isn't covered by this check, such as a message, a release or a merge through GitHub. Those stop only [when the agent is ended](#when-an-agent-is-ended). Neither is a push with `--no-verify`, or one that an agent left running when it ended by itself. Several overlapping pushes that all make the same new branch can bring it back once after it was merged and deleted.

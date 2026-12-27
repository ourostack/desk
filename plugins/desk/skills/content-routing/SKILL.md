---
name: content-routing
description: Use before encoding product behavior, interfaces, installation contracts, defaults, compatibility promises, release rules, lessons, or new skills, and before building or changing a tool, hook or rule that other agents meet, or when a mistake another agent made, or nearly made, shouldn't happen again.
---

# Content routing — where does this belong?

Durable content fails when it lands in the wrong home. A general principle wedged into an operator's personal rules file blurs into always-on background and never fires at the moment it applies; an operator-specific preference shipped into a shared plugin imposes one person's taste on everyone who uses it. This skill is the decision tree for getting the home right the first time — the encode-flow skills (`curator`, `friction-management`, `lesson-capture`) consult it whenever they choose a destination.

## The substrate, in one picture

- A **workspace** is one operator's desk: their state (tracks, tasks, friction, planning) **and** their operator-specific rules (voice, output preferences, name resolutions, their particular risk tolerance). It is per-operator and per-context — and there can be **many desk instances**: a work desk, a personal desk, an autonomous agent's own desk, each a separate workspace repo consuming the same plugins. These instances split along an **identity axis** as much as a purpose one: a work desk authenticates as an *employer-managed* account, a personal desk as a *personal* account. That identity is what decides which account a given push lands under — the generic seed an overlay later instantiates with concrete account names.
- A **product repository** owns the product being built. Its source, documentation, and executable tests define the product's behavior, interfaces, installation contracts, defaults, compatibility promises, and release rules. Those contracts do not become workspace or plugin content merely because an agent discovered or discussed them there.
- The **plugins** are the shared code every desk consumes:
  - a **generic substrate plugin** (`desk`) plus the **pinned engineering provider** (`superpowers`) — vendor-neutral. Repo-authored integration belongs in Desk; pristine upstream payload changes require the maintained provenance/update path, not an in-place fork.
  - **overlay plugins** that layer employer- or context-specific behavior on top of the generic substrate — these hold content that's *general to that context* but can't ship in the public generic plugins.

So content lives in exactly one of four homes: the product repository, a workspace, a generic plugin, or an overlay plugin. A team that shares a workspace adds its team workspace and its own team tooling (see "When a team shares a workspace").

## The routing decision

1. **Product-defining?** — behavior, interfaces, installation contracts, defaults, compatibility promises, and release rules for the product being built. → Put the contract in the **product repository's source, documentation, and executable tests**. A workspace can retain task state or an attributed perspective. A plugin can retain a reusable agent capability. Neither should become the product's source of truth.
2. **Specific to THIS operator / context?** — a voice preference, a personal name resolution, an emotional reaction, their particular risk tolerance. → It stays in the **workspace**. If a general kernel sits underneath the instance, leave a ≤3-line instance + a pointer to the general home, and route the kernel per step 3.
3. **General — would a *different* operator, or a *different* agent, benefit?** → the **body** goes to a **plugin**; the workspace keeps only the instance + pointer.
   - **Generic, no employer/context-specific content** → the **public generic Desk integration**. Do not edit the pinned provider to encode local rules. Strip employer/context-specific terms before publication; an internal tool, repository or account name is not a generic example.
   - **General to a context but employer/context-specific** (names an internal tool, account model, or repo that can't go public) → the matching **overlay plugin**.
   - **Within the chosen plugin**, pick the surface by *when it must apply*:
     - **Every turn / unconditionally** → the layer's **always-on foundation** skill, injected once at session start (Desk's is `using-desk`). Keep it to the essence; its procedure still goes in the skill that runs it. Agent bodies carry identity and context only.
     - **At one moment** — a specific operation, a decision point, a surface the agent touches → a **skill** (description-gated; fires when its trigger matches).

## When a team shares a workspace

A team on Crew adds two homes: its **team workspace** and its own **team tooling** (a plugin in its tooling repository, or in the workspace's `plugins/` folder). Route tooling and team content to the lowest layer where it is honest:

- **General agent-work tooling**, useful to any operator anywhere → Desk, or Crew when it is about working in a shared workspace. Shipping is the usual case: "open a pull request, wait for the required checks, merge, verify on `main`" works the same for every team, so it lives in Crew's `shared-desk-conventions`, not in one team's tooling, and a team that needs more says so there. The team's tooling keeps only what is its own, such as how to run its own check.
- **Employer-specific but not team-specific** → that employer's overlay. For example, meeting capture that drives the employer's meeting service belongs in the overlay, so every team there inherits it.
- **One team's own process** → that team's tooling, written as skills, because skills are how agents carry process. It composes the layers below instead of rebuilding them. For example, a team's way of digesting customer meetings lives in its tooling, built on the overlay's meeting capture.
- **Shared context and evidence** → the team workspace. Tooling repositories never hold team state.
- **A change to a repository the team doesn't own** → a pull request on that repository, plus a heads-up to its owner. Never copy its content into your own layer to avoid that pull request.

## Discoverability vs. mutability — thin front-door skills over a paired context repo

Two independent axes decide how a capability splits between a plugin skill and workspace files:

- **Discoverability** decides where the trigger lives. Put a one-line pointer in the always-on foundation only when every session needs it; use a description-gated skill so it loads on matching intent without bloating unrelated turns; leave reference files in the workspace for the skill to pull on demand.
- **Mutability** decides where the data lives. Plugin skills go through release and install cycles, so they own stable procedure, decision trees, and checks — never live environment lists, mutable inventories, or copied upstream wikis.

When a plugin is **paired with a context repository** (such as a shared team workspace), keep the skill as a thin front door that reads live inventories and facts from `_shared/` and team routing maps and playbooks from `_meta/`. Those files update immediately on `main` without cutting a plugin release.

When a plugin runs **standalone with no paired context repository**, keep it thin anyway. Check standard shared-workspace paths first when they exist, and otherwise fall back to thin, dated pointers (`checked: YYYY-MM-DD`, the minimal load-bearing rule, and the canonical upstream URL) rather than copied external documentation.

**Self-heal on contact (no calendar review cadence).** Whenever an agent sees a live portal, command, error, or upstream source disagree with a recorded contract or inventory, update the record immediately instead of scheduling periodic reviews.

## The self-check — run before writing into a workspace or plugin

First ask: *"Does this define the product being built?"* If yes, route it to the product repository before considering who raised it or which agent needs it.

Otherwise ask: *"Is the rule BODY universal enough that an operator who isn't this one — or a different agent entirely — would also benefit?"*

If yes, the body belongs in a plugin (route per the decision above) and the rules file keeps only the instance + pointer. **Do not wedge a general-principle body in under an "operator said X" framing.** That semantic mis-tag turns the agent's application gate into *"is this an operator-X context?"* instead of the rule's real trigger — and the rule silently fails to fire when it should. "Obviously generic on first surfacing" is enough to extract; you don't have to wait for a second instance.

## Fold new context into existing docs

Fold new context into existing docs when possible.

## Design what agents use for the agent

Tools for agents are designed by their user: the agent. When building anything agents use (Desk, its skills, hooks, tools and messages), ask "what would I want to use, and what would confuse me?" and decide from that. The human is the conversation partner, not the customer.

**Show, and let them choose.** Ari: "no handcuffs, ever - shift left". A handcuff is a tool stopping an agent from something it could do and has decided to do. A test or CI check that reports a defect in finished work and names the fix isn't one. When an agent makes a mistake, or nearly does, find the moment before it where one fact would have changed the choice, and put that fact where the agent is already looking then:

1. Best, in what it reads before it acts: the tool's description, or the reply to the step before.
2. Otherwise, in a note at the action. Say which rule or fact applies, why, and what the agent may want instead, and let the action go ahead. A note can arrive after the action has run, so also say how to undo it. If it can't be undone, the fact belongs in 1.

Two things still say no. A call that can't work, such as one missing a field, fails and says how to fix it. A decision that belongs to a person stays theirs: their microphone, and the human gates `using-desk` lists (a send in their voice, money, irreversible acts, their credentials). When you find a handcuff already there, look up what it was added for and show that instead. A wait or an extra step isn't a handcuff, but it slows every agent: add one only with evidence of the harm it prevents and another agent's review (`lesson-capture`).

## Each rule has one owner

Each layer states only what it adds, and triggered skills keep their procedures.

## Callable-back artifacts land when drafted

A reusable artifact the operator might ask for in a later session (a command, a query, a config snippet, a paste-ready draft, a decision) goes into the desk when you draft it, not only into the conversation: the relevant task or track, a tips note, the review folder, wherever it will be found. The test: if the operator said tomorrow "get that X we made", could a fresh session with no memory of this one grep it out of the desk? Ephemeral reasoning, one-shot answers and scratch stay in chat. An explicit no-write instruction overrides this.

## Placing a whole skill: engine, skin, and the canonical library

A skill is a *capability*, not just a rule, so it routes the same way (whose? general? which plugin? which surface?) with two additions that decide its layer at author time.

**The engine/skin test.** Ask the self-check in its sharper form: *would a worker in a different context, a different employer or a different team, want this capability unchanged?*

- **All of it** yes: it is a generic **engine** and belongs in the generic layer.
- **Only part** yes: **split it.** The generic engine goes down (the generic plugin, or the canonical library below); the thin context-specific **skin** stays up in the overlay and *composes* the engine. Do not place a half-generic skill whole in the overlay: that traps the engine one layer too high, where a different context has to rebuild it instead of inheriting it.

**The canonical library + plugin bundles.** A generic capability does **not** need its own plugin. The substrate keeps standalone skills in a **canonical library** (installed individually); a **plugin is a curated bundle** that ships *copies* of the canonical skills it wants its consumers to inherit by default. So:

- a wholly generic engine: author it once in the **canonical library**; any plugin that wants it auto-available **bundles a copy** (opt-in for everyone else). The canonical copy is source-of-truth; the bundle copy must not drift from it.
- a **new plugin**: stand one up only when a *coherent set* of capability wants to be inherited as one dependency by a whole class of consumers, never for a lone builder (which is just a library skill).

**The gate, at author time.** Before a new skill lands in the nearest or most-specific plugin by default, run the test. Wholly generic goes to the canonical library; generic engine plus a context skin gets split; wholly context-specific goes to the context plugin. The default home is the *lowest* layer the capability is honest at, not the *closest* one to where you happen to be working.

## A move is finished when everyone can see it

When you move, split or rename a repository, package or folder that other agents work in, the old home says what moved, where it went and the rule for new work, in its README and AGENTS.md, in the same change. Agents read AGENTS.md only when they start, so also announce the move where running agents will see it, such as the team's announcement file or channel. Where agents working in the old repository can't see that channel, open an issue labelled `moved` in each old repository, and close it once that repository's README and AGENTS.md point to the new home. A fleet steward, when there is one, checks both on every pass and briefs the running sessions the move affects.

## Pointer shape — what stays in the workspace after extraction

> ### Short rule title (DATE)
>
> See `plugins/<plugin>/.../SKILL.md` (or the layer's foundation skill) "Section name" (added/migrated DATE in `<org>/<repo>#N`). Instance: *"verbatim quote"* (DATE) — one-sentence context.

## Cross-references

- `directory-structure` — where files go *within* a workspace. This skill is the layer above it: workspace-vs-plugin, and which plugin.
- `curator` / `friction-management` / `lesson-capture` — the encode flows that consult this routing when choosing a home for an encoded entry.
- This skill is the **generic** map. The product repository carries the product contract. An **overlay** can ship a companion skill (e.g. an `<overlay>-content-routing`) that names concrete repos and accounts plus the cross-repo discipline. The **workspace** can hold operator-exact literals such as paths and account names. So: generic decision here → product contract in its repository → context map in the overlay → operator instance in the workspace.

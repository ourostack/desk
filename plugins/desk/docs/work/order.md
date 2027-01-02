# The order work gets an agent in

First goes an open issue labelled `fixes-main`, asked for or not, or the card that has it once its step for it can be done now, because a red main or a release nobody can install stops everybody. So whatever files such an issue by itself sets that label.

Then comes [what is hurting somebody](hurting.md), then what [somebody asked for](asked-for.md), then, in this order:

- issues whose `Look again by:` has passed, because a look is quick

- issues labelled `priority`, and cards that have one

- finished pull requests that only have a conflict, by themselves or for their issue

- issues labelled `bug` and those without any label, which nobody has sorted yet

- other issues and stopped pull requests

- the other cards

A pull request with a conflict counts as finished when it isn't a draft, is set to merge or was in the merge queue since its last commit, and has no open review comment, no label `blocked`, `waiting` or `on-hold`, and no `Look again by:` that a person wrote since that commit.

Issues go newest first.

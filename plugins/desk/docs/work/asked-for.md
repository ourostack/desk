# Work somebody asked for

Cards somebody asked for come before the rest: those with an open item under `## Asked for`, or with `initiated_by: operator`. So do issues labelled `asked-for`: whoever files an issue because a person asked for it sets that label, and a card that has the issue takes its place.

The newest ask leads, by the date on an open item or the last dated line above it, such as `- **28 December 2026, 7:38pm, Robin:** "..."` (in this machine's own time, unless it says `Z` or `UTC`), and otherwise by when the card was made. An issue counts from when it was made or last reopened.

Asks with the same date take turns: the one that changed longest ago goes first, by what was last published in the card's folder, or on the issue and its pull request, or by when its last agent on this machine ended if that is later. Anybody's edit counts, and an agent on another machine counts once it has published something.

An issue, pull request or card that an asked-for card waits for takes its place, and so does a card that one of its open steps points to with `task:<track>/<slug>`. When that pull request fixes issues, the oldest of them that can be done takes the place.

That goes on from card to card, whether the place comes from the card's own ask or from its issue, and a paused card passes nothing on.

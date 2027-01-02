# Steps that are blocked, merged or for a person

A `blocked` step waits for whoever unblocks it, unless it ends with a [wait](waits.md) or was handed to a card that has ended.

A `merged` step is ready, because somebody has to see it released, unless it ends with a [wait](waits.md), or every step that depends on it does: then the card waits for that.

A step called `tell-the-person` is for whoever talks to that person, so a card with nothing else left waits.

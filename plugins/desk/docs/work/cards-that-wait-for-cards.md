# Cards that wait for other cards

A step with `task:<track>/<slug>` in its evidence is in that card's hands: it waits until that card is finished, and so does every step that depends on it. The card's other steps go on.

A `blocked` step with nothing but that link is ready once the other card is finished, cancelled or gone, because somebody has to settle it.

A card with `depends_on` or `blocked_by` in its frontmatter waits as a whole.

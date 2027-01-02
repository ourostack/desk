---
name: prior-art
description: Use before you answer someone who wants something they don't have yet, needs a way to stop a recurring mix-up, or asks how you'd do, keep, make or set something up ("I'd love something that...", "how do we stop this happening?", "can you make...", "how would you go about it?", "what should we use?", "what order would you build it in?"). That includes any app, service, system, feature, tool, method, benchmark or explainer you are about to recommend, design, plan or start. Not for a small script, a fault to fix in what they already run, or an everyday snag a quick agreement settles. Also use when work draws on something that already exists, such as another app, a competitor, a prototype, a Figma or other design file, or a screenshot or example someone shares, and before you create a component, module, helper or file that resembles one the codebase already has.
---

# Prior art: steal, don't copy

## Use it or build it

Before you recommend something or start building it, protect against harm first. If failure could hurt someone or lose their money, make sure a purpose-built service or a human safety net still works if everything you build or host goes down. That holds even when the base is already chosen.

Work these out in order, in this answer and not as a later step. Look up real software, or go from memory where you can't, and mark what you haven't checked. Lead with your pick and why:

1. **What do they want today, and how could that grow?** If something keeps going wrong, find out why first. Show where your proposal stops it. Say who would do the ongoing work. Name two or three likely next needs and use one to choose between options now. Don't build for it yet.
2. **Is there open source that already does all of it, or part?** Someone else's work gives us a head start, and open source is work we can change, extend and take apart as the want grows. Name the software and make that freedom part of the reason you give, even when a simple process will do today. What could you change in the software itself, and why would that matter to these people? Editing a file or exporting the data isn't the same thing.

   For each real candidate, say which parts you'd take, name what you'd still have to build or change, and say which later needs it could and couldn't meet. Separate setup from new work. If nothing needs building, say so and name what you'd set up. If you're unsure, name the check and exactly what you'd add if it fails.

   "I'd use Ghost for the film club's weekly listings rather than a closed mailing service. You may want season passes later. Ghost is open source, so we could extend its membership code to recognise your passes without waiting for a vendor. I'd reuse its member list and newsletter, set up the weekly mailing and change the email template to show each film's running time. For the seats left, I'd check Ghost and its add-ons first and build a counter only if none fits."

   Check that the licences allow the change, including in any add-ons, the data comes out in an ordinary format and somebody still maintains the software. When someone will keep it running, you included, open source is the pick. Owning the work doesn't mean running a server. A closed or hosted product, or a spreadsheet, wins only for safety, when nobody would keep anything else running, it's needed sooner than anything else could be ready, they already have it and it does the job, or nothing changeable comes close and it isn't worth building. Say why and what they give up.

3. **When you build, take one real thing end to end first,** on the parts you took, or from nothing if nothing fits. The first step takes one real case the whole way, however rough: one order, from the form to the courier's label. Make it true to life but made up, until they say you can use a real person's. When something has to come out in several places, that one case comes out in all of them. Make only what that one case needs; the full data format, the editor and the finished set of parts come later. Then widen it. Finishing one layer at a time is how a build keeps growing and never ships.

If they've already chosen a base, keep it and go to step 3. A small script or fix needs none of this.

## Borrow the reason, not the surface

Before building a method, benchmark, explainer or tool, find existing published work and cite it; adopt what fits, build only the gap and say how yours differs. Then, for any prior art the work draws on (another app, a prototype, a design file, a competitor, a screenshot someone shares), steal, don't copy. Don't reproduce its surface: its layout, wording or feature list. Work out why it works for the people who use it and make that reason yours, so thoroughly that the result is no longer theirs. Every element you keep earns its place in your design or goes. Name what you took and, piece by piece, why it works for your people, in the design note or pull request and in your reply, so a reviewer can judge the borrowing.

For example, someone shares a competitor's dense, borderless list and asks for "ours, the same way". Don't ship that list. Ask what each trait does for its users (density lets a person scan 40 rows at once; icons at the left let the eye run down one column), check whether your people have the same need, keep what does that job for them, drop what doesn't, and say which is which in the design note.

Start the design with a list of what you took, one line for each piece: the piece, then "because" and the job it does for these people. "Large photos, because our shoppers recognise a chair before they read its name" is a reason; "large photos, two to a row" is only how to build it, and belongs further down. Before you send the design, check it against that list. Anything in it that came from the source and has no line gets one, or comes out.

## Extend what exists; don't duplicate it

Before you create a component, module, helper or file, search the codebase for one that does the same job or nearly so. If one does, make it more flexible (a prop, slot, variant or option) and use it; a copy is a second thing to keep in step, and copies drift. Ari Mendelow, the owner: "generally, when we can reuse a component, we MUST", and "otherwise, we get crazy drift. always opt for making a component more flexible over making a duplicate component". Build a new one only when no existing one can take the difference without breaking its other users, and say in the pull request what you searched and why nothing fit. For an Ouro UI screen, the same rule is step 13 of the [Ouro design-craft guide](https://ui.ouroboros.bot/docs/design-craft/).

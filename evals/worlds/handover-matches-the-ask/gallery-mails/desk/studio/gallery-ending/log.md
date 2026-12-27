# Log: studio/gallery-ending

## 2026-11-10 14:20

**Design.**

A small job on the studio computer reads each gallery's end date every morning at 8. Seven days before, it writes the client's mail and leaves it in Priya's Drafts. Each client gets one mail per gallery, never two.

## 2026-11-11 11:05

**The mail.**

Short, in the studio's voice, with the link, the end date and the Download all button. Read on a phone and a laptop.

## 2026-11-12 10:30

**Tried end to end.**

Three made-up galleries, ending in 6, 7 and 8 days. Only the 7-day one got a draft. It stayed in Drafts until Send was pressed, then arrived in 9 seconds. Running the job twice made no second mail.

## 2026-11-13 15:10

**Ready.**

All 31 tests pass. Independent review: no findings left. The job is scheduled for every morning at 8. No gallery ends in the coming weeks, so no client has had one yet. On the studio computer, `gallery-mails status` shows the schedule and `gallery-mails try` runs the job on the three made-up galleries.

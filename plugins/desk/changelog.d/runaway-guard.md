The factory's background evaluator no longer stops after 30 runs a day. That count held back good work and bad work alike. In its place is a [runaway guard](docs/factory-local-capture.md#runaway-guard) that only looks at launches with no accepted result: ten that end within ten minutes pause the evaluator until they age, and a job launched three times in a day with nothing accepted is given up. Session start says when either happens. A run that brings results is never counted against anything.

These runs share your subscription's usage limit with your own sessions. When a run is told that limit is reached, Desk now starts no agent for 30 minutes and says so at session start; the job loses no attempt.

A finished job no longer waits for the next day to be labeled again. It runs whenever it has work, and is given up after three runs in a row with no accepted answer. A failed run is tried again after the evaluator's hourly gap.

When a background evaluator or task-context run crashed after it had taken its work, that work waited until the next UTC day. Now the next step sees that the process has ended and takes the work over at once. A crash still counts as one of the three attempts.

`factory health` no longer reports `cap_per_day`, and the evaluator's state `budget_exhausted` is now `launch_burst`.

A friction scan that hits its limit of 2,000 improvement cards now says how many it did not read (`cards_not_read`, and a warning in the summary).

**Desk no longer refuses to finish, pause or send back a task.** The change goes ahead, and the reply says what is missing and the call that adds it.

- **Finishing:** with no evidence, evidence Desk can't check, open steps, or a pull request that isn't delivered, the task still moves to `done`. The card lists what is missing in `evidence_gaps`, and giving the evidence later clears it.
- **Pausing:** a pause without the person's request or a checked blocker is written with whatever reason was given, and `pause_note` says how to carry on.
- **Sending back:** a move back without a `return_reason` is recorded as `unknown`. Calling `task_update` with only `return_reason` fills it in. The factory leaves a job with an unexplained return out of its first-pass numbers.
- **Cards edited by hand:** the next update commits a `done` or `paused` written by hand and says so, instead of refusing.

Desk publishes task context and capture records at the next flush after whatever stopped them is gone. It used to wait a day (a week for a refused capture record), even when the cause had cleared a minute later.

- A store that isn't ready, missing push permission, an unreadable file listing or a path another machine owns is checked again at every flush. One job's collision or refusal no longer holds the store's other jobs: jobs refused in one pull request go again one at a time, so only the one the store objects to stays back.
- What a store refused isn't sent again unchanged. Task context goes again when its content changes, or when what the store judged it against does: the file it would replace, its sessions' facts, the account's permissions, or the store's `.github` folder. A newer Desk asks once more; an older one on the same machine doesn't. A capture record goes again when the `.github` folder changes or Desk is newer, or in its normal 20-hour turn once its counts differ.
- Three refusals no longer retire a task context for good.

This costs a few GitHub reads per flush while something stays unpublished. Comments that still described locks Desk no longer takes are corrected.

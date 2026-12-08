---
name: task
description: Desk task card (`<track>/<slug>/task.md`).
match:
  filename: task.md
  path_glob: "*/*/task.md"
fields:
  schema_version:
    type: integer
    default: 1
    merge: max
  title:
    type: string
    required: true
    merge: conflict
  status:
    type: enum
    required: true
    default: drafting
    values:
      - drafting
      - processing
      - validating
      - collaborating
      - paused
      - blocked
      - done
      - cancelled
    merge: conflict
  track:
    type: string
    required: true
    merge: conflict
  created:
    type: datetime
    required: true
    merge: min
  updated:
    type: datetime
    required: true
    merge: max
  category:
    type: string
    merge: conflict
  cadence:
    type: string
    merge: conflict
  scheduledAt:
    type: datetime
    merge: conflict
  requester:
    type: string
    merge: conflict
  validator:
    type: string
    merge: conflict
  artifacts:
    type: list
    items: string
    merge: union
  active_bridge:
    type: string
    merge: conflict
  bridge_sessions:
    type: list
    items: string
    merge: union
  planning_complete:
    type: boolean
    merge: conflict
  adopted_at:
    type: datetime
    merge: min
  repos:
    type: list
  evidence:
    type: object
---

# Task

Matches Desk task cards at `<track>/<slug>/task.md`. Field merge strategies mirror `DESK_FRONTMATTER_MERGE_STRATEGIES` in `plugins/desk/mcp/src/util/frontmatter-merge.js`.

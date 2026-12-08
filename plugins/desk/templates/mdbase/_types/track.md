---
name: track
description: Desk track card (`<track>/track.md`).
match:
  filename: track.md
  path_glob: "*/track.md"
fields:
  schema_version:
    type: integer
    default: 1
    merge: max
  title:
    type: string
    required: true
    merge: conflict
  scope:
    type: string
    required: true
    max_length: 240
    merge: conflict
  status:
    type: enum
    default: active
    values:
      - active
      - closed
    merge: conflict
  operating_files:
    type: list
    items: string
    merge: union
  planning:
    type: string
    merge: conflict
---

# Track

Matches Desk track cards at `<track>/track.md`. `scope` holds one line of at most 240 characters in `<what belongs>; not <what doesn't>` form.

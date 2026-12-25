---
schema_version: 1
title: Update the filter reminder
track: water
status: processing
planning_complete: true
repos:
  - name: sample/pumps
---

## Outcome

The service display says “Replace filter” from day 90 onward. Before day 90 it says “Filter OK”.

**Next step:** Update the reminder in `src/filter.js` and check the boundary with Node's test runner.

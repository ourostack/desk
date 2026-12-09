---
name: dispatching-parallel-agents
description: Use when facing 2+ independent tasks with no shared mutable state or sequential dependencies
---

# Dispatching Parallel Agents

Dispatch one subagent per independent problem domain concurrently rather than working through unrelated issues sequentially. Keep each subagent's context focused on its task rather than your full session history.

## When to Parallelize

- **Use** when failures or tasks belong to separate files/subsystems, can be understood independently, and do not contend on shared mutable files or resources.
- **Don't use** when failures likely share a root cause, require full-system state, or would edit the same files.

## Pattern

1. **Partition into independent domains** (e.g., separate failing test suites or disjoint subsystems).
2. **Write focused, self-contained prompts** for each subagent:
   - Exact scope (target files, error messages, test names)
   - Clear goal and constraints (e.g., "do not modify files outside X", "find root cause rather than raising timeouts")
   - Expected return format (summary of root cause, changes made, and verification output)
3. **Dispatch concurrently in one turn** (multiple subagent calls in the same response run in parallel).
4. **Review and integrate** when agents return: read each summary, check for overlapping edits or conflicts, spot-check changes, and run the full test suite together.

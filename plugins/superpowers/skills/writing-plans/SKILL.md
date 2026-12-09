---
name: writing-plans
description: Use when you have a spec or requirements for a multi-step task, before touching code
---

# Writing Plans

Write implementation plans for an engineer unfamiliar with the codebase or spec. Document what they cannot infer: exact file paths, names and signatures, spec-pinned values, and the tests that prove each task. Keep changes DRY, YAGNI, TDD, and committed frequently.

**Save location:** `docs/superpowers/plans/YYYY-MM-DD-<feature-name>.md`, unless user or workspace preferences specify another path.

## Scope & Decomposition

- If the spec spans multiple independent subsystems, split into separate plans—each producing testable software on its own.
- Map created/modified files and their single responsibilities up front, following existing codebase conventions.
- Right-size tasks: each task is the smallest unit worth its own TDD cycle and independent review. Fold setup/scaffolding/docs into the task that needs them.

## Plan Document Header

Start every plan with this header:

```markdown
# [Feature Name] Implementation Plan

> **For agentic workers:** Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** [One sentence describing what this builds]
**Architecture:** [2-3 sentences about approach]
**Tech Stack:** [Key technologies/libraries]
**Spec:** [Path to the spec/design doc this plan implements]

## Global Constraints

[Project-wide requirements—version floors, dependency limits, naming/copy rules, platform requirements—one line each with exact values from the spec.]

## Review Focus

[Up to five input classes or failure modes the spec implies that could bite users—one line each naming the condition and expected behavior, with a corresponding test pinned in the owning task.]

---
```

## Task Structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py:123-145`
- Test: `tests/exact/path/to/test.py`

**Interfaces:**
- Consumes: [exact signatures from earlier tasks]
- Produces: [exact function names, parameter and return types for later tasks]

- [ ] **Step 1: Write the failing test**
  [Test name and assertions as code with exact spec values]
- [ ] **Step 2: Run test to verify it fails**
  Run: `pytest tests/path/test.py::test_name -v` — Expected: FAIL (missing behavior)
- [ ] **Step 3: Implement `function(input: InputType) -> ResultType` in `exact/path/to/file.py`**
  [One line on approach if needed; code block only for non-obvious algorithms or exact copy]
- [ ] **Step 4: Run test to verify it passes**
  Run: `pytest tests/path/test.py::test_name -v` — Expected: PASS
- [ ] **Step 5: Commit**
  `git add tests/path/test.py src/path/file.py && git commit -m "feat: add specific feature"`
````

Keep each step unambiguous without writing the whole program in the plan: pin test assertions, exact signatures, file paths, spec values, and verification commands, and avoid placeholders ("TBD", "handle edge cases").

## Self-Review

Check the completed plan yourself before handing it over:

1. **Spec coverage:** Every spec requirement maps to a task.
2. **Step clarity:** No vague placeholders and no full function transcripts where signature + tests suffice.
3. **Type consistency:** Names and signatures match across tasks.
4. **Review Focus:** Uncovered edge cases or failure modes are listed and paired with tests in owning tasks.
5. **Proportion:** Plan length stays proportional to the spec (a plan much longer than the code it describes is a transcript).

Fix any gaps inline.

## Execution Handoff

Link the saved plan for review (unless existing go already authorizes proceeding straight to execution). If an execution method is already set by the user or workspace, use it; otherwise recommend `superpowers:subagent-driven-development` (fresh subagent + review per task) or `superpowers:executing-plans` (inline in this session + one whole-branch review) based on task count, coupling, and risk.

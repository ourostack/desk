// parseFrontmatterLite — the dependency-free card reader the tidy
// migration's Detect uses when gray-matter isn't installed (M4-5).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import matter from "gray-matter"
import { parseFrontmatterLite } from "../../../../../plugins/desk/mcp/src/desk/frontmatter-lite.js"

// gray-matter caches parses by content, so each call gets a fresh string.
let salt = 0
function grayMatterData(text) {
  salt += 1
  return matter(`${text}${" ".repeat(salt % 7)}`).data
}

function sameAsGrayMatter(text, fields) {
  const expected = grayMatterData(text)
  const actual = parseFrontmatterLite(text).data
  for (const field of fields) assert.deepEqual(actual[field], expected[field], `${field} in ${JSON.stringify(text)}`)
}

test("a file without frontmatter is all content", () => {
  assert.deepEqual(parseFrontmatterLite("just a body\n"), { data: {}, content: "just a body\n", matter: "" })
  assert.deepEqual(parseFrontmatterLite(""), { data: {}, content: "", matter: "" })
})

test("a cold launcher sees the same return reasons, including a folded refusal", () => {
  const text = [
    "---",
    "returns:",
    '  - "2026-12-16T01:00:00Z done processing changed_ask after_delivery"',
    "  - >-",
    "    2026-12-17T01:00:00Z done processing unknown after_delivery",
    "    refused=unknown",
    "  - 2026-12-18T01:00:00Z done processing agent_error",
    "    after_delivery refused=defect",
    "org:",
    "  existing_files:",
    "    - prices.txt",
    "---",
    "",
  ].join("\n")
  sameAsGrayMatter(text, ["returns", "org"])
  sameAsGrayMatter('---\nreturns: [\n  "2026-12-18T01:00:00Z done processing unknown after_delivery"\n]\n---\n', ["returns"])
  for (const quote of ["", '"']) sameAsGrayMatter(`---\nreturns: [\n  ${quote}2026-12-18T01:00:00Z done processing unknown after_delivery\n  refused=defect${quote}\n]\n---\n`, ["returns"])
  assert.deepEqual(parseFrontmatterLite(text, { strict: true }).data.returns, grayMatterData(text).returns)
})

test("top-level scalars read as YAML reads them", () => {
  const text = [
    "---",
    "double: \"say \\\"hi\\\" \\\\ there\"",
    "single: 'it''s'",
    "plain: processing",
    "commented: active # a note",
    "empty:",
    "hash_only: # nothing",
    "tilde: ~",
    "nothing: null",
    "yes: true",
    "no: false",
    "count: 3",
    "day: 2026-08-01",
    "stamp: 2026-08-01T00:00:00Z",
    "local: 2026-08-01T10:00:00",
    "spaced: 2026-08-01 10:00:00 +02:00",
    "short_zone: 2026-08-01T1:00:00+2",
    "quoted_stamp: '2026-08-01T00:00:00Z'",
    "scope: billing; not payroll",
    "list:",
    "  - https://github.com/o/r/pull/7",
    "not a key line",
    "---",
    "body line",
  ].join("\r\n")
  const { data, content, matter: raw } = parseFrontmatterLite(text)
  assert.equal(data.double, 'say "hi" \\ there')
  assert.equal(data.single, "it's")
  assert.equal(data.plain, "processing")
  assert.equal(data.commented, "active")
  assert.equal(data.empty, null)
  assert.equal(data.hash_only, null)
  assert.equal(data.tilde, null)
  assert.equal(data.nothing, null)
  assert.equal(data.yes, true)
  assert.equal(data.no, false)
  assert.equal(data.count, 3)
  assert.equal(data.day.toISOString(), "2026-08-01T00:00:00.000Z")
  assert.equal(data.stamp.toISOString(), "2026-08-01T00:00:00.000Z")
  assert.equal(data.local.toISOString(), "2026-08-01T10:00:00.000Z")
  assert.equal(data.spaced.toISOString(), "2026-08-01T08:00:00.000Z")
  assert.equal(data.short_zone.toISOString(), "2026-07-31T23:00:00.000Z")
  assert.equal(data.quoted_stamp, "2026-08-01T00:00:00Z")
  assert.equal(data.scope, "billing; not payroll")
  assert.equal(data.list, null, "nested values are not parsed")
  assert.equal(content, "body line")
  assert.match(raw, /https:\/\/github\.com\/o\/r\/pull\/7/)
  assert.ok(raw.startsWith("\ndouble:"))
})

test("the fields the checks read agree with gray-matter on the review's edge cases", () => {
  for (const text of [
    '---\nstatus: "done" # note\n---\n',
    "---\nstatus: 'it''s' # x\n---\n",
    "---\nscope: >\n  billing disputes;\n  not payroll\n---\n",
    "---\nscope: >-\n  billing disputes;\n  not payroll\n\n  second\n---\n",
    "---\nscope: |\n  a\n  b\n---\n",
    "---\nscope: |+ # kept\n  a\n\n---\n",
    "---\nscope: >\nstatus: x\n---\n",
    "---\nupdated: 2026-08-01 10:00:00 +02:00\n---\n",
    "---\nupdated: 2026-08-01T10:00:00.5-0130\n---\n",
    "---\nupdated: 2026-08-01T10:00:00.5-01:30\n---\n",
    "---\nartifacts: [a,\n  b]\nstatus: x\n---\n",
    "---\nartifacts: {a: '[', b: \"]\"}\nstatus: x\n---\n",
    "---\nstatus: processing\n",
  ]) {
    sameAsGrayMatter(text, ["status", "updated", "scope"])
  }
})

test("a block gray-matter rejects is rejected, so the card is skipped on both paths", () => {
  for (const text of [
    "---\nstatus: a\nstatus: b\n---\n",
    '---\nstatus: "a\n---\n',
    "---\nstatus: 'a\n---\n",
    '---\nstatus: "a" b\n---\n',
    "---\ntitle: [unclosed\nstatus: processing\n---\n",
  ]) {
    assert.throws(() => grayMatterData(text), undefined, `gray-matter must reject ${JSON.stringify(text)}`)
    assert.throws(() => parseFrontmatterLite(text), /^Error: frontmatter: /, JSON.stringify(text))
  }
})

test("an unclosed frontmatter block runs to the end of the file, as under gray-matter", () => {
  const { data, content } = parseFrontmatterLite("---\nstatus: processing\n")
  assert.equal(data.status, "processing")
  assert.equal(content, "")
})

test("the reader agrees with gray-matter on what a Desk tool writes", () => {
  const text = matter.stringify("Body\n", {
    schema_version: 1,
    title: "refund-flow-cleanup",
    status: "processing",
    created: "2026-09-20T00:00:00Z",
    updated: "2026-09-20T00:00:00Z",
    scope: "billing disputes; not payroll",
  })
  const expected = matter(text)
  const actual = parseFrontmatterLite(text)
  assert.deepEqual(actual.data, expected.data)
  assert.equal(actual.content, expected.content)
})

test("track operating file lists agree with gray-matter on block and flow forms", () => {
  for (const declaration of [
    "operating_files:\n  - README.md\n  - 'policy, final.md'\n  - state/",
    "operating_files:\n- README.md\n- state/",
    "operating_files: [README.md, 'policy, final.md', state/]",
    'operating_files: ["README.md",\n  "policy.md", "state/"]',
    "operating_files: [README.md # note, stray.md\n  , state/]",
    "operating_files: ['it''s.md']",
    'operating_files: ["stray\\n.md"]',
    "operating_files: []",
    matter.stringify("", { operating_files: ["README.md", "policy.md", "state/"] }).split("---")[1].trim(),
  ]) {
    sameAsGrayMatter(`---\n${declaration}\nscope: billing; not payroll\n---\n`, ["operating_files", "scope"])
  }
})

test("unsupported operating file sequences stay invalid instead of creating exemptions", () => {
  for (const declaration of [
    "operating_files:",
    "operating_files: # no entries",
    "operating_files:\n  policy.md",
    "operating_files: [policy.md] trailing",
    "operating_files: [{nested: policy.md}]",
    'operating_files:\n  - "bad\\x20escape.md"',
    'operating_files:\n  - "unterminated\\',
  ]) {
    const entries = parseFrontmatterLite(`---\n${declaration}\n---\n`).data.operating_files
    assert.ok(!Array.isArray(entries) || entries.some(entry => typeof entry !== "string"), declaration)
  }
})

test("an explicit null operating_files value cannot introduce exemptions from indented text", () => {
  const parsed = parseFrontmatterLite("---\noperating_files: null\n  - stray.md\n---\n")
  assert.equal(Array.isArray(parsed.data.operating_files), false)
})

test("non-string YAML operating file entries cannot become filename exemptions", () => {
  for (const value of ["FALSE", "True", "NULL", "Null", "0xFF", "-0xFF", "+0xFF", "0b11", "-0b11", "+0b11", "012", "1.5", "1e3", ".Inf", ".NaN", "1:20"]) {
    for (const declaration of [`operating_files: [${value}]`, `operating_files:\n  - ${value}`]) {
      const text = `---\n${declaration}\n---\n`
      assert.notEqual(typeof grayMatterData(text).operating_files[0], "string", value)
      assert.notEqual(typeof parseFrontmatterLite(text).data.operating_files[0], "string", value)
    }
    sameAsGrayMatter(`---\noperating_files: ["${value}"]\n---\n`, ["operating_files"])
  }
})

test("nested YAML mappings (including Desk evidence records) agree with gray-matter in block and flow forms", () => {
  const deskDoneCard = [
    "---",
    "schema_version: 1",
    'title: "Fix shift roster"',
    "status: done",
    'created: "2026-12-16T00:00:00.000Z"',
    'updated: "2026-12-16T00:05:00.000Z"',
    "track: synthetic",
    'validator: "desk:observer"',
    "repos:",
    "  - name: target",
    '    local_path: ""',
    "    mode: local",
    "evidence:",
    "  kind: commit",
    '  ref: "98fa2230386677889900aabbccddeeff11223344"',
    '  recorded_at: "2026-12-16T00:05:00.000Z"',
    "---",
    "",
    "# Done",
    "",
  ].join("\n")
  sameAsGrayMatter(deskDoneCard, ["schema_version", "title", "status", "created", "updated", "track", "validator", "evidence"])

  for (const text of [
    "---\nevidence: # verified commit\n  kind: commit\n  ref: 98fa22303866\n  recorded_at: 2026-12-16T00:05:00Z\n  verified: true\n  attempts: 2\n  note: 'it''s fine' # comment\n  empty:\n---\n",
    "---\nmeta:\n  outer:\n    inner: ok\n    summary: |-\n      line one\n      line two\n---\n",
    '---\nevidence: { kind: commit, ref: "98fa22303866", recorded_at: "2026-12-16T00:05:00Z", nested: { ok: true } }\n---\n',
    "---\nevidence: {}\n---\n",
    "---\nevidence:\n  # comment only\nstatus: done\n---\n",
    '---\nevidence: { "kind": "commit", \'ref\': \'abc\', count: 1, escaped: "a\\"b", apostrophe: \'it\'\'s\', empty_list: [], nested_list: [a, [b]], bare, }\n---\n',
    "---\nevidence:\n  tags: [a, b]\n  kind: commit\n---\n",
  ]) {
    sameAsGrayMatter(text, ["evidence", "meta", "status"])
  }

  for (const bad of [
    "---\nevidence:\n  kind: commit\n  kind: pr\n---\n",
    '---\nevidence: { kind: commit, kind: pr }\n---\n',
    "---\nevidence:\n  kind: commit\n  not a mapping line\n---\n",
    "---\nevidence:\n    kind: commit\n  ref: misaligned\n---\n",
    "---\nevidence: { a: [unclosed }\n---\n",
  ]) {
    assert.throws(() => grayMatterData(bad), undefined, `gray-matter must reject ${JSON.stringify(bad)}`)
    assert.throws(() => parseFrontmatterLite(bad), /^Error: frontmatter: /, JSON.stringify(bad))
  }

  // A block mixing mapping keys and sequence entries at the same indent stays null so card-level readers (such as workspace-tidy's repos parser) can inspect raw matter without losing the card.
  const mixed = parseFrontmatterLite("---\nstatus: processing\nrepos:\n  invalid: map\n  - mode: remote\n---\n")
  assert.equal(mixed.data.status, "processing")
  assert.equal(mixed.data.repos, null)
})

test("strict mode rejects merge-conflict markers, malformed lines/fences, trailing flow junk, and malformed sequences while accepting valid Desk cards", () => {
  const validCard = [
    "---",
    "schema_version: 1",
    'title: "Shift roster"',
    "status: done",
    "repos:",
    "  # comment inside sequence",
    "  - name: target",
    '    local_path: ""',
    "    mode: local",
    "    nested_empty:",
    '    paths: ["src/**"]',
    "    wrapped-continuation",
    "  -",
    "  - empty_sub:",
    "  - bare-item",
    "evidence: { kind: commit, ref: \"a\\\"b\", note: 'it''s' } # inline comment",
    "tags: [a, b]",
    "---",
    "",
    "# Body",
    "",
  ].join("\n")
  const parsed = parseFrontmatterLite(validCard, { strict: true })
  assert.equal(parsed.data.status, "done")
  assert.equal(parsed.data.evidence.kind, "commit")
  assert.equal(parsed.data.evidence.ref, 'a"b')
  assert.equal(parsed.data.evidence.note, "it's")
  assert.deepEqual(parsed.data.tags, ["a", "b"])

  for (const invalid of [
    "no frontmatter at all\n",
    "--- extra\nstatus: done\n---\n",
    "---\nstatus: done\n",
    "---\nstatus: done\n<<<<<<< HEAD\nstatus: blocked\n=======\n>>>>>>> other\n---\n",
    "---\nstatus: done\n---\n<<<<<<< HEAD\nbody a\n=======\nbody b\n>>>>>>> other\n",
    "---\n: [unclosed\n---\n",
    "---\nnot a key line\nstatus: done\n---\n",
    "---\n  unexpected_indent: true\nstatus: done\n---\n",
    '---\nevidence: { kind: commit, ref: "abc" } trailing-junk\n---\n',
    "---\ntags: [a, b] junk\n---\n",
    "---\nrepos:\n  invalid: map\n  - mode: remote\n---\n",
    "---\nrepos:\n  - mode: remote\n bad-indent: x\n---\n",
    "---\nrepos:\n  - mode: remote\n  not-a-seq-item\n---\n",
    '---\nrepos:\n  - name: "unclosed\n---\n',
    '---\nrepos:\n  - name: target\n    paths: ["src/**"] junk\n---\n',
  ]) {
    assert.throws(() => parseFrontmatterLite(invalid, { strict: true }), /^Error: frontmatter: /, JSON.stringify(invalid))
  }
})



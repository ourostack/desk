import { test } from "node:test"
import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { deskFailure } from "../../../../../plugins/desk/mcp/src/runtime/desk-failure.js"
import { vagueFailuresIn } from "../../../../../plugins/desk/mcp/src/lib/ouro-ui/registry/ouro/ax/precise-copy.ts"
import { mkTempRoot } from "../_temp_roots.js"
import { NO_POSIX_MODES } from "../_platform.js"
import { nativeSnapshot, buttonSnapshot, editingSnapshot, inspectedDOM, fakeDriver, framedSnapshot, pageNode, PASSWORD, FRAME_TEXT, FALLBACK_TEXT, FRAME_TYPED, FRAME_EDITED } from "./_auth_fixtures.js"
import { browserEnv } from "../../../../blackbox/lib/world.mjs"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const auth = require("../../../../../plugins/desk/mcp/web-auth.cjs")

function sanitize(packet) {
  let next = 0
  return auth.prepare(packet, auth.inspect(inspectedDOM(packet).root), "main", () => ++next).tree
}

function noPassword(value) {
  assert.equal(JSON.stringify(value).includes(PASSWORD), false)
  assert.ok(JSON.stringify(value).includes("[redacted]"))
}

// Every node of a snapshot tree, in page order.
function all(node) { return [node, ...(node.children || []).flatMap(all)] }

// A page mid-navigation: each capture sees a newer document than the DOM read just before it.
function navigating(packet) { packet.documents[0].nodes.backendNodeId[0] += 1000 }

// One snapshot attempt, so a single injected invalidation is the final answer.
const ONCE = { snapshotAttempts: 1 }

function adapterFor(native, root, timeout = 5000) {
  return auth.create(native.context, root, timeout, ONCE)
}

function overlappingValueSnapshot(values, label) {
  const packet = nativeSnapshot({ value: values[0] })
  const table = packet.documents[0].nodes
  const s = text => { packet.strings.push(text); return packet.strings.length - 1 }
  table.attributes[3][3] = s(label)
  table.parentIndex.push(2)
  table.nodeType.push(1)
  table.nodeName.push(table.nodeName[3])
  table.nodeValue.push(-1)
  table.backendNodeId.push(105)
  table.attributes.push([s("type"), s("password")])
  table.inputValue.index.push(4)
  table.inputValue.value.push(s(values[1]))
  const layout = packet.documents[0].layout
  layout.nodeIndex.push(4)
  layout.styles.push(layout.styles[2].slice())
  layout.bounds.push([0, 0, 100, 20])
  layout.text.push(-1)
  return packet
}

function hookStageWrites(root, afterWrite) {
  const original = fs.promises.open
  fs.promises.open = async (...args) => {
    const file = await original(...args)
    if (String(args[0]).startsWith(root) && args[1] === "wx") {
      const write = file.writeFile.bind(file)
      file.writeFile = async (...data) => {
        const result = await write(...data)
        afterWrite(args[0])
        return result
      }
    }
    return file
  }
  return () => { fs.promises.open = original }
}

test("the production collector redacts native property-only empty revealed autocomplete and hidden controls", () => {
  for (const packet of [nativeSnapshot(), nativeSnapshot({ value: "" }), nativeSnapshot({ type: "text" })]) {
    assert.equal(packet.strings.includes("value"), false, "the property is not a value attribute")
    noPassword(sanitize(packet))
  }
  const hidden = nativeSnapshot()
  for (const key of ["nodeIndex", "styles", "bounds", "text"]) hidden.documents[0].layout[key].pop()
  const result = sanitize(hidden)
  noPassword(result)
  const input = result.children[0].children[0].children[0]
  assert.equal(input.visible, false)
  const autocomplete = nativeSnapshot({ type: "text" })
  autocomplete.strings.push("autocomplete", "current-password")
  autocomplete.documents[0].nodes.attributes[3].push(autocomplete.strings.length - 2, autocomplete.strings.length - 1)
  noPassword(sanitize(autocomplete))
})

test("the production collector protects native CSS editing inheritance designMode and missing styles", () => {
  for (const mode of ["read-write", "read-write-plaintext-only", "future-editing-mode"]) noPassword(sanitize(editingSnapshot(mode)))
  const inherited = editingSnapshot()
  inherited.documents[0].layout.styles[1][2] = inherited.documents[0].layout.styles[2][2]
  noPassword(sanitize(inherited))
  const designMode = editingSnapshot()
  for (const style of designMode.documents[0].layout.styles) style[2] = designMode.documents[0].layout.styles[2][2]
  noPassword(sanitize(designMode))
  for (const missing of [[], [-1, -1, -1]]) {
    const packet = editingSnapshot()
    packet.documents[0].layout.styles[2] = missing
    noPassword(sanitize(packet))
  }
  const missingRow = editingSnapshot()
  for (const key of ["nodeIndex", "styles", "bounds", "text"]) missingRow.documents[0].layout[key].splice(2, 1)
  noPassword(sanitize(missingRow))
})

test("control values are collected before earlier read-only labels and text are rendered", () => {
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const inputName = table.nodeName[3], inputAttributes = table.attributes[3], value = table.inputValue.value[0]
  table.parentIndex = [-1, 0, 1, 2, 3, 2]
  table.nodeType = [9, 1, 1, 1, 3, 1]
  table.nodeName = [table.nodeName[0], table.nodeName[1], table.nodeName[2], s("SPAN"), s("#text"), inputName]
  table.nodeValue = [-1, -1, -1, -1, s(PASSWORD), -1]
  table.backendNodeId = [101, 102, 103, 105, 106, 104]
  table.attributes = [[], [], [], [s("aria-label"), s("Echo " + PASSWORD)], [], inputAttributes]
  table.inputValue = { index: [5], value: [value] }
  const css = packet.documents[0].layout.styles[0]
  packet.documents[0].layout.nodeIndex = [1, 2, 3, 4, 5]
  packet.documents[0].layout.styles = [1, 2, 3, 4, 5].map(() => css.slice())
  noPassword(sanitize(packet))
})

test("overlapping native values redact the union of original matches without rewriting placeholders", () => {
  for (const { values, label, expected } of [
    { values: ["a", "aSECRET"], label: "aSECRET", expected: "[redacted]" },
    { values: ["aSECRET", "a"], label: "aSECRET", expected: "[redacted]" },
    { values: ["abc", "bcd"], label: "abcd", expected: "[redacted]" },
    { values: ["bcd", "abc"], label: "abcd", expected: "[redacted]" },
    { values: ["aa", "a"], label: "aaa", expected: "[redacted]" },
    { values: ["redacted", "secret"], label: "secret", expected: "[redacted]" },
    { values: ["a", "aSECRET"], label: "aSECRET / aSECRET", expected: "[redacted] / [redacted]" },
    { values: ["abc", "bcd"], label: "safe", expected: "safe" },
  ]) {
    const tree = sanitize(overlappingValueSnapshot(values, label))
    assert.equal(tree.children[0].children[0].children[0].name, expected)
  }
})

test("overlapping native values cannot leak suffixes into owned snapshot text or artifacts", async () => {
  const root = await mkTempRoot("auth-overlap-artifact-")
  const native = fakeDriver({ packet: overlappingValueSnapshot(["a", "aSECRET"], "aSECRET") })
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["snapshot", "--save"])
    assert.equal(result.snapshot.children[0].children[0].children[0].name, "[redacted]")
    assert.equal(JSON.stringify(result).includes("SECRET"), false)
    assert.equal(result.text.includes("SECRET"), false)
    const artifact = fs.readFileSync(result.artifact, "utf8")
    assert.equal(artifact.includes("SECRET"), false)
    assert.ok(artifact.includes("[redacted]"))
  } finally { await adapter.close() }
})

test("overlap match budgets accept the boundary and refuse excess before rendering", () => {
  const allowed = sanitize(overlappingValueSnapshot(["a", "z"], "a".repeat(200000)))
  assert.equal(allowed.children[0].children[0].children[0].name, "[redacted]")
  assert.throws(() => sanitize(overlappingValueSnapshot(["a", "z"], "a".repeat(200001))), /AUTH_OUTPUT_TOO_LARGE/u)
})

// The sign-in page plus `extra` visible DIVs, the shape of a large real page such as a store product page.
function widePage(extra) {
  const packet = nativeSnapshot()
  const document = packet.documents[0]
  const nodes = document.nodes
  packet.strings.push("DIV")
  const div = packet.strings.length - 1
  const css = document.layout.styles[0]
  for (let i = 0; i < extra; i++) {
    nodes.parentIndex.push(2); nodes.nodeType.push(1); nodes.nodeName.push(div); nodes.nodeValue.push(-1)
    nodes.backendNodeId.push(1000 + i); nodes.attributes.push([])
    document.layout.nodeIndex.push(nodes.nodeType.length - 1); document.layout.styles.push(css.slice())
    document.layout.bounds.push([0, 0, 100, 20]); document.layout.text.push(-1)
  }
  return packet
}

test("large real pages are read; a main document beyond 100,000 nodes is refused", () => {
  const tree = sanitize(widePage(25000))
  assert.equal(tree.children[0].children[0].children.length, 25001)
  noPassword(tree)
  assert.throws(() => sanitize(widePage(100000)), /AUTH_OUTPUT_TOO_LARGE/u)
})

test("malformed native control and style fields refuse instead of guessing", () => {
  for (const mutate of [
    (p) => { p.documents[0].nodes.inputValue = { index: [], value: [] } },
    (p) => { p.documents[0].nodes.inputValue.value[0] = 100000 },
    (p) => { p.documents[0].nodes.inputValue.index.push(3); p.documents[0].nodes.inputValue.value.push(0) },
    (p) => { p.documents[0].layout.styles[0] = [0, 1] },
    (p) => { p.documents[0].frameId = p.strings.length },
  ]) {
    const packet = nativeSnapshot()
    mutate(packet)
    assert.throws(() => sanitize(packet), /AUTH_/u)
  }
  const clean = nativeSnapshot()
  const scope = auth.inspect(inspectedDOM(clean).root)
  let reads = 0
  Object.defineProperty(clean, "strings", { get() { reads++; throw new Error(PASSWORD) } })
  assert.throws(() => auth.prepare(clean, scope, "main", () => 1), /AUTH_/u)
  assert.equal(reads, 0)
})

test("controls in open and closed shadow roots read as redacted, without refs", () => {
  const packet = nativeSnapshot()
  const dom = inspectedDOM(packet)
  const host = dom.root.children[0].children[0]
  const input = host.children.pop()
  host.shadowRoots = [{ nodeType: 11, nodeName: "#document-fragment", nodeId: 6, backendNodeId: 106, shadowRootType: "open", children: [input] }]
  packet.strings.push("open")
  packet.documents[0].nodes.shadowRootType = { index: [3], value: [packet.strings.length - 1] }
  let next = 0
  const prepared = auth.prepare(packet, auth.inspect(dom.root), "main", () => ++next)
  noPassword(prepared.tree)
  assert.equal(prepared.targets.some((target) => target.id === 104), false)
  assert.equal(prepared.tree.children[0].children[0].children[0].name, undefined, "opaque shadow data has no raw label")
  for (const type of ["closed", "unknown"]) {
    host.shadowRoots[0].shadowRootType = type
    packet.strings.push(type)
    packet.documents[0].nodes.shadowRootType.value = [packet.strings.length - 1]
    const scope = auth.inspect(dom.root)
    assert.deepEqual(scope.closedIn, [host.nodeName.toLowerCase()], "a picture can say where its blur did not reach")
    const read = auth.prepare(packet, scope, "main", () => ++next)
    noPassword(read.tree)
    assert.equal(read.targets.some((target) => target.id === 104), false, "nothing inside has a ref")
  }
})

test("a child frame's document is read inside its owner: its text shows, its fallback does not, and what was typed there stays redacted", () => {
  const packet = framedSnapshot()
  let next = 0
  const prepared = auth.prepare(packet, auth.inspect(inspectedDOM(packet).root), "main", () => ++next)
  const text = JSON.stringify(prepared.tree)
  assert.ok(text.includes("Main product title"))
  assert.ok(text.includes(FRAME_TEXT), "the frame's page text is read")
  for (const hidden of [FALLBACK_TEXT, FRAME_TYPED, FRAME_EDITED, PASSWORD]) assert.equal(text.includes(hidden), false, hidden)
  assert.equal(prepared.frames, 0)
  const frame = prepared.tree.children[0].children[0].children.find((node) => node.role === "frame")
  assert.equal(frame.children[0].role, "document")
  assert.ok(JSON.stringify(frame).includes(FRAME_TEXT))
  const control = prepared.targets.find((target) => target.id === 205)
  assert.ok(control, "a control in the frame has a ref")
  assert.match(control.path, /^html:nth-of-type\(1\) > body:nth-of-type\(1\) > input:nth-of-type\(1\)$/u, "its path is from the frame's own document")
})

test("what may have been typed in a child frame is scrubbed where the main document copies it; frame page text is not", () => {
  for (const typed of [FRAME_TYPED, FRAME_EDITED]) {
    const text = JSON.stringify(sanitize(framedSnapshot({ echo: "Sending " + typed })))
    assert.equal(text.includes(typed), false)
    assert.ok(text.includes("Main product title Sending [redacted]"))
  }
  const page = JSON.stringify(sanitize(framedSnapshot({ echo: FRAME_TEXT })))
  assert.ok(page.includes(FRAME_TEXT), "read-only frame text is page text, not a secret")
  const controls = framedSnapshot({ echo: "Draft CHILD_TEXTAREA_688_00000000000000 for USB" })
  const child = controls.documents[1].nodes
  const s = (text) => controls.strings.push(text) - 1
  child.parentIndex.push(2, 2)
  child.nodeType.push(1, 1)
  child.nodeName.push(s("TEXTAREA"), s("INPUT"))
  child.nodeValue.push(-1, -1)
  child.backendNodeId.push(208, 209)
  child.attributes.push([], [s("type"), s("hidden")])
  child.textValue = { index: [child.nodeType.length - 2], value: [s("CHILD_TEXTAREA_688_00000000000000")] }
  child.inputValue.index.push(child.nodeType.length - 1)
  child.inputValue.value.push(s("US"))
  const drafted = JSON.stringify(sanitize(controls))
  assert.equal(drafted.includes("CHILD_TEXTAREA_688_00000000000000"), false, "a frame's textarea value is scrubbed")
  assert.ok(drafted.includes("for USB"), "a frame's hidden code is page content")
  for (const mutate of [
    (p) => { p.documents[1].nodes = undefined },
    (p) => { p.documents[1].nodes.nodeValue.pop() },
    (p) => { p.documents[1].nodes.parentIndex[2] = 5 },
    (p) => { p.documents[1].nodes.nodeType = [] },
  ]) {
    const packet = framedSnapshot()
    const scope = auth.inspect(inspectedDOM(packet).root)
    mutate(packet)
    assert.throws(() => auth.prepare(packet, scope, "main", () => 1), /AUTH_FRAME_COVERAGE_REFUSED/u)
  }
  const large = framedSnapshot()
  const scope = auth.inspect(inspectedDOM(large).root)
  large.documents[1].nodes.nodeType = new Array(100001).fill(1)
  assert.throws(() => auth.prepare(large, scope, "main", () => 1), /AUTH_OUTPUT_TOO_LARGE/u)
})

test("only frame owners may own child documents, and the main document must come first", () => {
  const dom = inspectedDOM(framedSnapshot())
  dom.root.children[0].children[0].children[0].contentDocument = { nodeType: 9, nodeName: "#document", backendNodeId: 999, children: [] }
  assert.throws(() => auth.inspect(dom.root), /AUTH_FRAME_COVERAGE_REFUSED/u)
  for (const mutate of [
    (p) => { p.documents[0].nodes.contentDocumentIndex.index = [3] },
    (p) => { p.documents[0].nodes.contentDocumentIndex.value = [0] },
    (p) => { p.documents[0].nodes.contentDocumentIndex.value = [2] },
    (p) => { p.documents[0].nodes.contentDocumentIndex = { index: [5] } },
    (p) => { p.documents.reverse() },
  ]) {
    const packet = framedSnapshot()
    const scope = auth.inspect(inspectedDOM(packet).root)
    mutate(packet)
    assert.throws(() => auth.prepare(packet, scope, "main", () => 1), /AUTH_/u)
  }
})

test("an eval's value is the function's result when it is a function, and the value itself otherwise", () => {
  assert.equal(auth.CALL([(element) => `on ${element}`, "the button"]), "on the button")
  assert.equal(auth.CALL(["just text", null]), "just text")
})

test("the page storage function lists, reads, writes, deletes and clears local or session storage", () => {
  const store = () => { const items = new Map(); return { get length() { return items.size }, key: (index) => [...items.keys()][index], getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, value), removeItem: (key) => items.delete(key), clear: () => items.clear() } }
  globalThis.window = { localStorage: store(), sessionStorage: store() }
  try {
    for (const kind of ["local", "session"]) {
      assert.equal(auth.STORE([kind, "set", "k", "v"]), null)
      assert.equal(auth.STORE([kind, "get", "k"]), "v")
      assert.deepEqual(auth.STORE([kind, "list"]), { k: "v" })
      auth.STORE([kind, "delete", "k"])
      assert.equal(auth.STORE([kind, "get", "k"]), null)
      auth.STORE([kind, "set", "a", "b"])
      auth.STORE([kind, "clear"])
      assert.deepEqual(auth.STORE([kind, "list"]), {})
    }
    auth.STORE(["local", "set", "only", "here"])
    assert.deepEqual(auth.STORE(["session", "list"]), {})
  } finally { delete globalThis.window }
})

test("actions pass literal data, scripts and the formerly refused commands run as given, and only unusable snapshot options are refused", async () => {
  const root = await mkTempRoot("auth-actions-")
  const native = fakeDriver()
  native.page.evaluateHandle = () => { throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  try {
    const snapshot = await adapter.call(["snapshot"])
    noPassword(snapshot)
    const input = snapshot.snapshot.children[0].children[0].children[0]
    const literal = 'fake "quote"\n`backtick` ${notExecuted}; --json'
    const result = await adapter.call(["fill", input.ref, literal])
    noPassword(result)
    assert.equal(JSON.stringify(result).includes(literal), false)
    assert.equal(native.calls.find((call) => call[0] === "fill")[1], literal)
    native.page.evaluateHandle = async (script) => ({ script, dispose: async () => {} })
    native.page.evaluate = async (script, argument) => {
      native.calls.push(["page.evaluate", script === auth.CALL ? "call" : script, argument])
      return argument?.[0]?.script !== undefined ? { script: argument[0].script, argument: null } : { script: "storage", argument }
    }
    const dialogs = []
    native.page.once = (event, handler) => { dialogs.push(handler); native.calls.push(["page.once", event]) }
    for (const method of ["down", "up"]) native.page.keyboard[method] = async (...args) => { native.calls.push([`keyboard.${method}`, ...args]) }
    for (const method of ["move", "down", "up"]) native.page.mouse[method] = async (...args) => { native.calls.push([`mouse.${method}`, ...args]) }
    const evaluated = await adapter.call(["eval", "() => document.title"])
    assert.deepEqual(evaluated.result, { script: "() => document.title", argument: null }, "a script runs as given and its value comes back as it is")
    assert.ok(evaluated.page.url)
    const code = await adapter.call(["run-code", "async (page) => page.url()"])
    assert.equal(code.result, "https://app.example.test/work")
    assert.deepEqual((await adapter.call(["console"])).result, [])
    await adapter.call(["keydown", "Shift"])
    await adapter.call(["keyup", "Shift"])
    await adapter.call(["mousemove", "5", "6"])
    await adapter.call(["mousedown", "left"])
    await adapter.call(["mouseup"])
    await adapter.call(["mousedown"])
    await adapter.call(["mouseup", "right"])
    await adapter.call(["dialog-accept", "yes"])
    await adapter.call(["dialog-dismiss"])
    const seen = []
    dialogs[0]({ accept: async (text) => { seen.push(["accept", text]); throw new Error("already handled") } })
    dialogs[1]({ dismiss: async () => { seen.push(["dismiss"]); throw new Error("already handled") } })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(seen, [["accept", "yes"], ["dismiss"]])
    native.page.emit("console", { type: () => "log", text: () => "plain" })
    native.page.emit("console", { type: () => "warning", text: () => "careful" })
    native.page.emit("console", { type: () => "error", text: () => "broken" })
    native.page.emit("console", { type: () => "trace", text: () => "odd kind" })
    assert.deepEqual((await adapter.call(["console"])).result.map((message) => message.text), ["plain", "careful", "broken", "odd kind"])
    for (let at = 0; at < 200; at++) native.page.emit("console", { type: () => "log", text: () => `filler ${at}` })
    const kept = (await adapter.call(["console"])).result
    assert.equal(kept.length, 200, "the console keeps the last 200 messages")
    assert.equal(kept[0].text, "filler 0")
    assert.deepEqual((await adapter.call(["console", "warning"])).result, [], "the earlier ones have scrolled out")
    native.page.emit("console", { type: () => "log", text: () => "plain" })
    native.page.emit("console", { type: () => "warning", text: () => "careful" })
    native.page.emit("console", { type: () => "error", text: () => "broken" })
    native.page.emit("console", { type: () => "trace", text: () => "odd kind" })
    assert.deepEqual((await adapter.call(["console", "warning"])).result.map((message) => message.text), ["careful", "broken", "odd kind"])
    assert.deepEqual((await adapter.call(["console", "error"])).result.map((message) => message.text), ["broken", "odd kind"])
    await assert.rejects(adapter.call(["console", "loud"]), /AUTH_ARGUMENTS_REFUSED/u)
    const field = snapshot.snapshot.children[0].children[0].children[0].ref
    assert.deepEqual((await adapter.call(["eval", "(el) => el.id", field])).result.script, "(el) => el.id", "a ref runs the function with its element")
    native.handles.get(104).setInputFiles = async (files) => { native.calls.push(["setInputFiles", files]) }
    await adapter.call(["upload", field, "/one.txt", "/two.txt"])
    assert.deepEqual(native.calls.find((call) => call[0] === "setInputFiles")[1], ["/one.txt", "/two.txt"])
    await assert.rejects(adapter.call(["eval", "() => 1", "nope"]), /AUTH_TARGET_REFUSED/u)
    await assert.rejects(adapter.call(["eval", "() => 1", "e999"]), /AUTH_TARGET_REFUSED/u)
    native.page.keyboard.down = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["keydown", "A"]), (error) => /AUTH_ACTION_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
    const original = native.page.evaluateHandle
    native.page.evaluateHandle = async () => { throw null }
    await assert.rejects(adapter.call(["eval", "() => 1"]), /AUTH_SCRIPT_FAILED(?!.*The script said)/u)
    native.page.evaluateHandle = original
    assert.deepEqual((await adapter.call(["localstorage-get", "key"])).result.argument.slice(0, 3), ["local", "get", "key"])
    await adapter.call(["sessionstorage-set", "k", "v"])
    await adapter.call(["goto", "file:///etc/hosts"])
    await adapter.call(["goto", "javascript:1"])
    assert.ok(native.calls.some((call) => call[0] === "goto" && call[1] === "file:///etc/hosts"), "any address is passed on")
    assert.ok(native.calls.some((call) => call[0] === "page.once" && call[1] === "dialog"))
    assert.ok(native.calls.some((call) => call[0] === "keyboard.down" && call[1] === "Shift") && native.calls.some((call) => call[0] === "mouse.up" && call[1]?.button === "right"))
    for (const args of [["snapshot", "--raw"], ["snapshot", "--json"], ["snapshot", "--filename=../outside"]]) {
      const before = native.calls.length
      await assert.rejects(adapter.call(args), /AUTH_ARGUMENTS_REFUSED/u)
      assert.equal(native.calls.length, before)
    }
    assert.equal(native.calls.some((call) => call[0] === "cdp" && /^Runtime\.(?:evaluate|callFunctionOn)/u.test(call[1])), false, "scripts go through the page API, never raw protocol evaluation")
  } finally { await adapter.close() }
})

test("frame contradictions and API errors never return raw failure text or artifacts", async () => {
  for (const hook of [
    ({ method }) => { if (method === "Page.getFrameTree") throw new Error(PASSWORD) },
    ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") throw new Error(PASSWORD) },
  ]) {
    const root = await mkTempRoot("auth-refusal-")
    const native = fakeDriver({ hook })
    const adapter = adapterFor(native, root)
    try {
      await assert.rejects(adapter.call(["snapshot", "--save"]), (error) => !error.message.includes(PASSWORD) && /AUTH_/u.test(error.message))
      assert.deepEqual(fs.readdirSync(root), [])
    } finally { await adapter.close() }
  }
})

test("a page that changes throughout a read is read from its one capture; a tab that closes during it refuses all output", async () => {
  for (const event of ["DOM.shadowRootPushed", "DOM.documentUpdated", "DOM.childNodeInserted", "DOM.attributeModified", "Runtime.executionContextDestroyed"]) {
    const root = await mkTempRoot("auth-fence-")
    const native = fakeDriver({ hook: ({ method, cdp }) => {
      if (method === "DOM.getDocument" || method === "DOMSnapshot.captureSnapshot") cdp.emit(event, {})
    } })
    const adapter = adapterFor(native, root)
    try {
      const result = await adapter.call(["snapshot", "--save"])
      noPassword(result)
      noPassword(fs.readFileSync(result.artifact, "utf8"))
      assert.equal(native.calls.filter((call) => call[0] === "cdp" && call[1] === "DOMSnapshot.captureSnapshot").length, 1, "one capture, no re-reads")
      assert.equal(native.calls.some((call) => call[0] === "waitForSelector"), false, "a snapshot binds no element")
      await adapter.call(["click", inputRef(result)])
      assert.equal(native.calls.filter((call) => call[0] === "click").length, 1, "its refs act on the busy page")
    } finally { await adapter.close() }
  }
  const root = await mkTempRoot("auth-fence-close-")
  const native = fakeDriver({ hook: ({ method, cdp }) => { if (method === "DOMSnapshot.captureSnapshot") cdp.emit("close", {}) } })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_CONTEXT_REFUSED/u)
    assert.deepEqual(fs.readdirSync(root), [])
  } finally { await adapter.close() }
})

test("owned artifacts contain only sanitized production DTOs", async () => {
  const root = await mkTempRoot("auth-artifact-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["snapshot", "--save"])
    noPassword(result)
    assert.equal(path.dirname(result.artifact), root)
    const bytes = fs.readFileSync(result.artifact, "utf8")
    assert.equal(bytes.includes(PASSWORD), false)
    assert.ok(bytes.includes("[redacted]"))
  } finally { await adapter.close() }
})

test("failed reader setup cannot be reused without complete domain admission", async () => {
  const root = await mkTempRoot("auth-setup-")
  let enabled = 0
  const native = fakeDriver({ hook: ({ method }) => {
    if (method === "DOM.enable" && enabled++ === 0) throw new Error(PASSWORD)
  } })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot"]), /AUTH_/u)
    const result = await adapter.call(["snapshot"])
    noPassword(result)
    assert.equal(enabled, 2, "the failed reader must not bypass DOM enable on retry")
  } finally { await adapter.close() }
})

test("a command timeout closes the owned context and cannot publish late artifacts", async () => {
  const root = await mkTempRoot("auth-timeout-")
  const native = fakeDriver()
  const send = native.cdp.send
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise((resolve) => setTimeout(resolve, 80))
    return send(...args)
  }
  const adapter = adapterFor(native, root, 20)
  await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_TIMEOUT/u)
  assert.ok(native.calls.some((call) => call[0] === "context.close"))
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(fs.readdirSync(root).filter((name) => !/^screenshot-[0-9a-f-]{36}\.png$/u.test(name)), [], "only the evidence picture is kept")
  await adapter.close()
})

test("a capture that arrives after a command timeout never creates a staged .tmp file", async () => {
  const nonPictures = (dir) => fs.readdirSync(dir).filter((name) => !/^screenshot-[0-9a-f-]{36}\.png$/u.test(name))
  const root = await mkTempRoot("auth-timeout-late-capture-")
  const native = fakeDriver()
  let releaseCapture
  const held = new Promise((resolve) => { releaseCapture = resolve })
  const send = native.cdp.send
  let first = true
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot" && first) { first = false; await held }
    return send(...args)
  }
  const openedTmp = []
  const originalOpen = fs.promises.open
  fs.promises.open = async (...args) => {
    if (String(args[0]).startsWith(root) && args[1] === "wx") openedTmp.push(path.basename(String(args[0])))
    return originalOpen(...args)
  }
  const adapter = adapterFor(native, root, 50)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_TIMEOUT/u)
    releaseCapture()
    await adapter.close()
    assert.deepEqual(openedTmp, [], "a capture that arrives after timeout must not create a .tmp file")
    assert.deepEqual(nonPictures(root), [], "only the evidence picture is kept")
  } finally {
    releaseCapture()
    fs.promises.open = originalOpen
    await adapter.close().catch(() => {})
  }
})

test("a command timeout drains an in-flight snapshot write so no .tmp file remains when it rejects", async () => {
  const nonPictures = (dir) => fs.readdirSync(dir).filter((name) => !/^screenshot-[0-9a-f-]{36}\.png$/u.test(name))
  const root = await mkTempRoot("auth-timeout-inflight-write-")
  const native = fakeDriver()
  let markClosed
  const contextClosed = new Promise((resolve) => { markClosed = resolve })
  const close = native.context.close
  native.context.close = async () => { await close(); markClosed() }
  let writeEntered = false
  const originalOpen = fs.promises.open
  fs.promises.open = async (...args) => {
    const file = await originalOpen(...args)
    if (String(args[0]).startsWith(root) && args[1] === "wx") {
      const write = file.writeFile.bind(file)
      file.writeFile = async (...data) => {
        writeEntered = true
        await contextClosed
        return write(...data)
      }
    }
    return file
  }
  const adapter = adapterFor(native, root, 200)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_TIMEOUT/u)
    assert.equal(writeEntered, true, "snapshot write must be in flight when timeout closes the context")
    assert.deepEqual(nonPictures(root), [], "no .tmp or published snapshot remains when timeout rejects")
    await adapter.close()
    assert.deepEqual(nonPictures(root), [], "no .tmp or published snapshot remains after close")
  } finally {
    markClosed()
    fs.promises.open = originalOpen
    await adapter.close().catch(() => {})
  }
})

async function checkLateStageOpen(t, removalOutlastsClose) {
  const nonPictures = (dir) => fs.readdirSync(dir).filter((name) => !/^screenshot-[0-9a-f-]{36}\.png$/u.test(name))
  const root = await mkTempRoot("auth-timeout-late-open-")
  const native = fakeDriver()
  const timeout = 150
  const clock = t.mock.timers
  clock.enable({ apis: ["setTimeout"] })
  const openEntered = Promise.withResolvers()
  const heldOpen = Promise.withResolvers()
  let writeCalls = 0
  const originalOpen = fs.promises.open
  t.mock.method(fs.promises, "open", async (...args) => {
    const file = await originalOpen(...args)
    if (path.dirname(args[0]) === root && args[1] === "wx") {
      const write = file.writeFile.bind(file)
      file.writeFile = async (...data) => { writeCalls++; return write(...data) }
      openEntered.resolve(args[0])
      await heldOpen.promise
    }
    return file
  })
  const adapter = adapterFor(native, root, timeout)
  try {
    const command = assert.rejects(adapter.call(["snapshot", "--save"]), { authCode: "AUTH_TIMEOUT", message: /^AUTH_TIMEOUT:/u })
    const stage = await Promise.race([openEntered.promise, command])
    assert.ok(stage, "stage open must be in flight when timeout closes the context")
    clock.tick(timeout)
    // Let the fake driver collect evidence and close the context before expiring the separate staging drain.
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(native.calls.some(call => call[0] === "context.close"))
    clock.tick(timeout)
    await command

    // Real disk latency must not decide which side of close's deadline the removal falls on.
    const unlink = fs.promises.unlink
    t.mock.method(fs.promises, "unlink", async file => {
      if (file === stage) clock.tick(removalOutlastsClose ? timeout : timeout - 1)
      return unlink(file)
    })
    heldOpen.resolve()
    if (removalOutlastsClose) {
      await assert.rejects(adapter.close(), { authCode: "AUTH_TIMEOUT; retained cleanup uncertainty: AUTH_CLOSE_FAILED" })
    }
    await adapter.close()
    assert.equal(writeCalls, 0, "a stage open finishing after close must not write snapshot bytes")
    assert.deepEqual(nonPictures(root), [], "the late .tmp file is removed and nothing is published")
  } finally {
    heldOpen.resolve()
    await adapter.close()
  }
}

test("a stage open that outlasts a command timeout stays bounded, writes nothing and removes its .tmp file", async t => {
  await checkLateStageOpen(t, false)
})

test("close reports pending stage removal at its deadline and succeeds on retry", async t => {
  await checkLateStageOpen(t, true)
})

test("closing a native context whose CDP session already closed does not invoke a stale detach", async () => {
  const root = await mkTempRoot("auth-close-")
  const native = fakeDriver()
  const close = native.context.close
  native.context.close = async () => { await close(); native.cdp.emit("close") }
  native.cdp.detach = async () => { throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  await adapter.call(["snapshot"])
  await adapter.close()
})

test("tab creation failure reports possible effects without untrusted exception text", async () => {
  const root = await mkTempRoot("auth-tab-error-")
  const native = fakeDriver()
  native.context.newPage = async () => { throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["tab-new"]), (error) =>
      error.message.includes("AUTH_TAB_ACTION_FAILED") && error.message.includes("may have applied") && !error.message.includes(PASSWORD))
  } finally { await adapter.close() }
})

test("malformed native child-frame coverage is not treated as an empty frame tree", async () => {
  const root = await mkTempRoot("auth-frame-shape-")
  const native = fakeDriver()
  const send = native.cdp.send
  native.cdp.send = async (method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId: "loader" }, childFrames: {} } }
    return send(method, params)
  }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_FRAME/u)
    assert.deepEqual(fs.readdirSync(root), [])
  } finally { await adapter.close() }
})

test("a read is protected by its own capture: text made editable after it is redacted from the next read on", async () => {
  const root = await mkTempRoot("auth-css-continuity-")
  const packet = editingSnapshot("read-only")
  const change = () => {
    packet.strings.push("read-write")
    packet.documents[0].layout.styles[2][2] = packet.strings.length - 1
    packet.documents[0].layout.styles[3][2] = packet.strings.length - 1
  }
  const native = fakeDriver({ packet })
  const restore = hookStageWrites(root, change)
  const adapter = adapterFor(native, root)
  try {
    const saved = await adapter.call(["snapshot", "--save"])
    assert.ok(saved.text.includes(PASSWORD), "read-only page text at the capture is page text")
    assert.equal(JSON.parse(fs.readFileSync(saved.artifact, "utf8")).text, saved.text, "the artifact is that capture's read")
    noPassword(await adapter.call(["snapshot"]))
  } finally { restore(); await adapter.close() }
})

test("privately branded error data remains safe if public error properties are replaced", async () => {
  const root = await mkTempRoot("auth-error-data-")
  let reads = 0
  const owned = auth.fail("AUTH_FRAME_COVERAGE_REFUSED")
  for (const key of ["message", "authCode"]) Object.defineProperty(owned, key, { get() { reads++; throw new Error(PASSWORD) } })
  const native = fakeDriver({ hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") throw owned } })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot"]), (error) =>
      error.message.includes("AUTH_FRAME_COVERAGE_REFUSED") && !error.message.includes(PASSWORD))
    assert.equal(reads, 0)
  } finally { await adapter.close() }
})

test("rejected stage cleanup proceeds independently of failed handle disposal", async () => {
  for (const failUnlink of [false, true]) {
    const root = await mkTempRoot("auth-cleanup-independent-")
    const native = fakeDriver()
    for (const handle of native.handles.values()) handle.dispose = async () => { throw new Error(PASSWORD) }
    const restore = hookStageWrites(root, () => native.page.emit("crash"))
    const adapter = auth.create(native.context, root, 5000, ONCE)
    const original = fs.promises.unlink
    let attempts = 0
    fs.promises.unlink = async (file) => {
      if (String(file).startsWith(root)) {
        attempts++
        if (failUnlink) throw new Error(PASSWORD)
      }
      return original(file)
    }
    try {
      await assert.rejects(adapter.call(["snapshot", "--save"]), (error) => {
        assert.equal(error.message.includes(PASSWORD), false)
        assert.ok(error.message.includes("AUTH_CONTEXT_REFUSED"))
        assert.equal(error.message.includes("AUTH_HANDLE_CLEANUP_FAILED"), false, "a snapshot owns no element handles")
        if (failUnlink) assert.ok(error.message.includes("AUTH_ARTIFACT_CLEANUP_FAILED"))
        return true
      })
      assert.equal(attempts, 1, "owned stage removal is still attempted")
      assert.equal(fs.readdirSync(root).length, failUnlink ? 1 : 0)
    } finally {
      fs.promises.unlink = original
      restore()
      await adapter.close()
    }
  }
})

test("a replaced staged pathname is retained rather than blindly unlinked", async () => {
  const root = await mkTempRoot("auth-stage-identity-")
  let stage
  const native = fakeDriver()
  const restore = hookStageWrites(root, (file) => {
    stage = file
    fs.renameSync(stage, stage + ".displaced")
    fs.writeFileSync(stage, "FAKE_FOREIGN_FILE")
  })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), (error) =>
      error.message.includes("AUTH_STAGE_IDENTITY_REFUSED") &&
      error.message.includes("AUTH_ARTIFACT_CLEANUP_FAILED"))
    assert.equal(fs.readFileSync(stage, "utf8"), "FAKE_FOREIGN_FILE")
    assert.equal(fs.existsSync(stage + ".displaced"), true)
  } finally { restore(); await adapter.close() }
})

test("untrusted native error properties cannot become public error codes", async () => {
  const root = await mkTempRoot("auth-error-brand-")
  const native = fakeDriver({ hook: ({ method }) => {
    if (method === "DOMSnapshot.captureSnapshot") throw Object.assign(new Error(PASSWORD), { authCode: PASSWORD })
  } })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot"]), (error) =>
      /AUTH_/u.test(error.message) && !error.message.includes(PASSWORD))
  } finally { await adapter.close() }
})

test("stage-close failure preserves the write's own failure and remains available to owned cleanup", async () => {
  const root = await mkTempRoot("auth-stage-close-failure-")
  const native = fakeDriver()
  let closes = 0
  let opened
  let originalClose
  const restoreWrite = hookStageWrites(root, () => { throw auth.fail("AUTH_OUTPUT_TOO_LARGE") })
  const originalOpen = fs.promises.open
  fs.promises.open = async (...args) => {
    const file = await originalOpen(...args)
    if (String(args[0]).startsWith(root)) {
      opened = file
      originalClose = file.close.bind(file)
      file.close = async () => {
        closes++
        if (closes === 1) throw new Error(PASSWORD)
        return originalClose()
      }
    }
    return file
  }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), (error) =>
      error.message.includes("AUTH_OUTPUT_TOO_LARGE") &&
      error.message.includes("AUTH_STAGE_CLOSE_FAILED") &&
      !error.message.includes(PASSWORD))
    await adapter.close()
    assert.equal(closes, 2, "the still-owned file handle is retried during close")
  } finally {
    fs.promises.open = originalOpen
    restoreWrite()
    if (opened && originalClose) await originalClose()
    await adapter.close()
  }
})

test("successful tab creation carries effects through subsequent reader and protection failures", async () => {
  for (const failure of ["cdp", "domain", "protection"]) {
    const root = await mkTempRoot("auth-created-tab-failure-")
    const native = fakeDriver({ hook: ({ method }) => {
      if (failure === "domain" && method === "DOM.enable") throw new Error(PASSWORD)
      if (failure === "protection" && method === "DOMSnapshot.captureSnapshot") throw new Error(PASSWORD)
    } })
    let created = 0
    native.context.pages = () => created ? [native.page] : []
    native.context.newPage = async () => { created++; return native.page }
    if (failure === "cdp") native.context.newCDPSession = async () => { throw new Error(PASSWORD) }
    const adapter = adapterFor(native, root)
    try {
      const primary = failure === "protection" ? "AUTH_SNAPSHOT_FAILED" : "AUTH_READER_SETUP_FAILED"
      await assert.rejects(adapter.call(["tab-new"]), (error) =>
        error.message.includes(primary) && error.message.includes("may have applied") && !error.message.includes(PASSWORD))
      assert.equal(created, 1)
      assert.equal(native.context.pages().length, 1)
      assert.deepEqual(fs.readdirSync(root), [])
    } finally { await adapter.close() }
  }
})

test("a value typed after a read is redacted from the next read on, wherever the page repeats it", async () => {
  const root = await mkTempRoot("auth-value-continuity-")
  const packet = nativeSnapshot({ value: "" })
  packet.strings.push(PASSWORD)
  const marker = packet.strings.length - 1
  packet.documents[0].nodes.attributes[3][3] = marker
  const change = () => { packet.documents[0].nodes.inputValue.value[0] = marker }
  const native = fakeDriver({ packet })
  const restore = hookStageWrites(root, change)
  const adapter = adapterFor(native, root)
  try {
    const saved = await adapter.call(["snapshot", "--save"])
    assert.equal(JSON.parse(fs.readFileSync(saved.artifact, "utf8")).text, saved.text, "the artifact is that capture's read")
    noPassword(await adapter.call(["snapshot"]))
  } finally { restore(); await adapter.close() }
})

test("an action's element handle is disposed after use and a failed disposal is retained for owned close", async () => {
  for (const synchronous of [false, true]) {
    const root = await mkTempRoot("auth-action-handle-")
    const native = fakeDriver()
    const adapter = adapterFor(native, root)
    let attempts = 0
    let refuse = true
    try {
      const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
      assert.equal(native.calls.some((call) => call[0] === "waitForSelector"), false, "refs bind only when used")
      native.handles.get(104).dispose = () => {
        attempts++
        if (refuse) {
          if (synchronous) throw new Error(PASSWORD)
          return Promise.reject(new Error(PASSWORD))
        }
        return Promise.resolve()
      }
      await assert.rejects(adapter.call(["fill", input.ref, "literal"]), error =>
        /AUTH_HANDLE_CLEANUP_FAILED/u.test(error.message) && /may have applied/u.test(error.message) && !error.message.includes(PASSWORD))
      assert.equal(native.calls.filter((call) => call[0] === "fill").length, 1)
      assert.equal(attempts, 1)
      await assert.rejects(adapter.close(), /AUTH_HANDLE_CLEANUP_FAILED/u)
      refuse = false
      await adapter.close()
      assert.equal(attempts, 3, "close retries the still-owned rejected disposal")
    } finally { refuse = false; await adapter.close() }
  }
})

test("an action scrolls its element into view first, so a button enabled only once seen (GitHub's Authorize) is clicked", async () => {
  const root = await mkTempRoot("auth-action-scroll-")
  const native = fakeDriver()
  const handle = native.handles.get(104)
  let seen = false
  handle.scrollIntoViewIfNeeded = async (options) => { native.calls.push(["scrollIntoViewIfNeeded", options]); seen = true }
  // Like Playwright's click, the action waits for the element to be enabled before it would scroll; it never is unless seen.
  handle.click = async () => { if (!seen) throw new Error("timeout waiting for enabled " + PASSWORD); native.calls.push(["click"]) }
  const adapter = adapterFor(native, root)
  try {
    const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    await adapter.call(["click", input.ref])
    const order = native.calls.map((call) => call[0]).filter((name) => name === "scrollIntoViewIfNeeded" || name === "click")
    assert.deepEqual(order, ["scrollIntoViewIfNeeded", "click"])
    const scroll = native.calls.find((call) => call[0] === "scrollIntoViewIfNeeded")[1]
    assert.ok(scroll.timeout > 0 && scroll.timeout <= 2500, "the action's deadline is half the command's time, not all of it")
  } finally { await adapter.close() }
})

// Playwright's timeout error, as the client sees it: its class name is the only part the code relies on.
function timeoutError(message) {
  const error = new Error(message)
  error.name = "TimeoutError"
  return error
}

test("ref actions share one deadline under the command's time, so a stalled step fails before the command does", async () => {
  const root = await mkTempRoot("auth-action-deadline-")
  const native = fakeDriver()
  const handle = native.handles.get(104)
  const seen = []
  handle.scrollIntoViewIfNeeded = async (options) => { seen.push(["scroll", options.timeout]); await new Promise((resolve) => setTimeout(resolve, 300)) }
  handle.click = async (options) => { seen.push(["click", options.timeout]) }
  const adapter = adapterFor(native, root)
  try {
    const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    await adapter.call(["click", input.ref])
    const [scroll, click] = seen.map(([, timeout]) => timeout)
    assert.ok(scroll > 0 && scroll <= 2500)
    assert.ok(click >= 1 && scroll - click >= 200, "the click gets only what the scroll left of the shared deadline")
  } finally { await adapter.close() }
})

test("a Playwright timeout on an action keeps the context open with a recoverable code, and says nothing of the page", async () => {
  const root = await mkTempRoot("auth-action-covered-")
  const native = fakeDriver()
  const handle = native.handles.get(104)
  const click = handle.click
  const adapter = adapterFor(native, root)
  try {
    const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    handle.click = async () => { throw timeoutError("<span>" + PASSWORD + "</span> intercepts pointer events") }
    await assert.rejects(adapter.call(["click", input.ref]), error =>
      error.message.includes("AUTH_ACTION_COVERED") && error.message.includes("may have applied") && !error.message.includes(PASSWORD))
    assert.equal(native.calls.some((call) => call[0] === "context.close"), false, "the context is not closed")
    handle.click = click
    noPassword(await adapter.call(["snapshot"]))
  } finally { handle.click = click; await adapter.close() }
})

test("Playwright's timeout wording maps to fixed codes, and its text never reaches the output", async () => {
  const root = await mkTempRoot("auth-action-codes-")
  const native = fakeDriver()
  const handle = native.handles.get(104)
  const click = handle.click
  const adapter = adapterFor(native, root)
  const cases = [
    ["<div>" + PASSWORD + "</div> intercepts pointer events", "AUTH_ACTION_COVERED"],
    ["element is not visible " + PASSWORD, "AUTH_ACTION_NOT_READY"],
    ["element is not stable", "AUTH_ACTION_NOT_READY"],
    ["element is not enabled", "AUTH_ACTION_NOT_READY"],
    ["waiting for " + PASSWORD, "AUTH_ACTION_TIMEOUT"],
  ]
  try {
    const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    for (const [message, code] of cases) {
      handle.click = async () => { throw timeoutError(message) }
      await assert.rejects(adapter.call(["click", input.ref]), error =>
        error.message.includes(code) && !error.message.includes(PASSWORD) && !error.message.includes("intercepts"))
    }
    assert.equal(native.calls.some((call) => call[0] === "context.close"), false)
  } finally { handle.click = click; await adapter.close() }
})

test("an action disposes its element handle and binds the path of the ref it names", async () => {
  const root = await mkTempRoot("auth-action-bind-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    const input = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    await adapter.call(["fill", input.ref, "literal"])
    const waits = native.calls.filter((call) => call[0] === "waitForSelector")
    assert.equal(waits.length, 1)
    assert.match(waits[0][1], /^css=.*input:nth-of-type\(1\)$/u)
    assert.deepEqual(waits[0][2], { state: "attached", strict: true, timeout: 2000 })
    assert.ok(native.calls.some((call) => call[0] === "dispose" && call[1] === 104))
    const wait = native.page.mainFrame().waitForSelector
    native.page.mainFrame().waitForSelector = async () => { throw new Error(PASSWORD) }
    const next = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    await assert.rejects(adapter.call(["fill", next.ref, "literal"]), error =>
      /AUTH_TARGET_REFUSED/u.test(error.message) && !error.message.includes(PASSWORD))
    native.page.mainFrame().waitForSelector = wait
    const failing = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0]
    const handle = native.handles.get(104)
    const { click, dispose } = handle
    handle.click = async () => { throw new Error(PASSWORD) }
    handle.dispose = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["click", failing.ref]), error =>
      /AUTH_ACTION_FAILED/u.test(error.message) && !/AUTH_HANDLE_CLEANUP_FAILED/u.test(error.message) && !error.message.includes(PASSWORD),
      "the action's own failure is the primary report")
    await assert.rejects(adapter.close(), /AUTH_HANDLE_CLEANUP_FAILED/u, "the failed disposal stays owned")
    Object.assign(handle, { click, dispose })
  } finally { await adapter.close() }
})

test("tab selection retains Page identity when an unrelated earlier page closes", async () => {
  const root = await mkTempRoot("auth-page-selection-")
  const natives = [fakeDriver(), fakeDriver(), fakeDriver()]
  const context = natives[0].context
  let pages = natives.map(native => native.page)
  context.pages = () => pages.slice()
  context.newCDPSession = async page => natives.find(native => native.page === page).cdp
  for (const native of natives) {
    native.page.context = () => context
    native.page.isClosed = () => !pages.includes(native.page)
    native.page.close = async () => {
      pages = pages.filter(page => page !== native.page)
      native.page.emit("close")
    }
  }
  const adapter = auth.create(context, root, 5000)
  try {
    await adapter.call(["tab-select", "1"])
    await natives[0].page.close()
    assert.deepEqual(await adapter.call(["tab-list"]), { tabs: [{ index: 0, selected: true, url: "https://app.example.test/work" }, { index: 1, selected: false, url: "https://app.example.test/work" }] })
    await adapter.call(["goto", "https://synthetic.invalid/"])
    assert.equal(natives[1].calls.filter(call => call[0] === "goto").length, 1)
    assert.equal(natives[2].calls.filter(call => call[0] === "goto").length, 0)
    await adapter.call(["tab-close"])
    assert.deepEqual(pages, [natives[2].page])
  } finally { await adapter.close() }
})

test("a closed selected Page refuses navigation instead of choosing another tab", async () => {
  const root = await mkTempRoot("auth-selected-page-closed-")
  const native = fakeDriver()
  const other = fakeDriver()
  const context = native.context
  let pages = [native.page, other.page]
  context.pages = () => pages.slice()
  native.page.isClosed = () => !pages.includes(native.page)
  other.page.context = () => context
  context.newCDPSession = async page => page === native.page ? native.cdp : other.cdp
  const adapter = auth.create(context, root, 5000)
  try {
    await adapter.call(["snapshot"])
    pages = [other.page]
    native.page.emit("close")
    await assert.rejects(adapter.call(["goto", "https://synthetic.invalid/"]), /AUTH_CONTEXT_REFUSED/u)
    assert.equal(other.calls.some(call => call[0] === "goto"), false)
    await assert.rejects(adapter.call(["tab-close"]), /AUTH_TAB_REFUSED.*tab-list/u)
    await assert.rejects(adapter.call(["tab-select", "3"]), /AUTH_TAB_REFUSED.*tab-list/u)
    assert.deepEqual(pages, [other.page])
  } finally { await adapter.close() }
})

test("native inspection qualifies leaf counts templates and supported user-agent roots", () => {
  const dom = inspectedDOM(nativeSnapshot())
  const input = dom.root.children[0].children[0].children[0]
  delete input.children
  input.childNodeCount = 0
  input.shadowRoots = [{ shadowRootType: "user-agent" }]
  const template = { nodeType: 1, nodeName: "TEMPLATE", backendNodeId: 110,
    children: [], templateContent: { nodeType: 11, nodeName: "#document-fragment", backendNodeId: 111, children: [] } }
  dom.root.children[0].children[0].children.push(template)
  const scope = auth.inspect(dom.root)
  assert.ok(scope.controls.has(104))
  assert.ok(scope.nodes.has(111))
  input.childNodeCount = 1
  assert.throws(() => auth.inspect(dom.root), /AUTH_NATIVE_DATA_INVALID/u)
  input.childNodeCount = 0
  // Media controls, details and SVG use carry user-agent roots too; their trees are never walked or rendered.
  input.nodeName = "DIV"
  input.shadowRoots = [{ shadowRootType: "user-agent", nodeType: 11, nodeName: "#document-fragment", backendNodeId: 120,
    children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 121, nodeValue: PASSWORD }] }]
  const internal = auth.inspect(dom.root)
  assert.equal(internal.nodes.has(120) || internal.nodes.has(121), false)
  assert.equal(internal.controls.has(104), false)
  input.shadowRoots[0].shadowRootType = "closed"
  assert.deepEqual(auth.inspect(dom.root).closedIn, ["div"], "a closed root of the page's own is read")
  input.shadowRoots[0].shadowRootType = "user-agent"
  // Template content is inert: its fragment is recorded, its children (whatever their count) are not walked.
  template.templateContent.childNodeCount = 1
  template.templateContent.children = [{ nodeType: 1, nodeName: "INPUT", backendNodeId: 112, children: [] }]
  const inert = auth.inspect(dom.root)
  assert.ok(inert.nodes.has(111))
  assert.equal(inert.nodes.has(112) || inert.controls.has(112), false)
  template.templateContent.nodeType = 1
  assert.throws(() => auth.inspect(dom.root), /AUTH_NATIVE_DATA_INVALID/u)
})

test("native textareas excluded content comments and unlabeled opaque regions stay private", () => {
  for (const name of ["TEXTAREA", "SCRIPT", "DIV", "#comment"]) {
    const packet = nativeSnapshot()
    const nodes = packet.documents[0].nodes
    packet.strings.push(name)
    nodes.nodeName[3] = packet.strings.length - 1
    nodes.attributes[3] = []
    if (name === "TEXTAREA") {
      nodes.textValue = nodes.inputValue
      nodes.inputValue = { index: [], value: [] }
    } else {
      nodes.inputValue = { index: [], value: [] }
      if (name === "#comment") nodes.nodeType[3] = 8
      if (name === "DIV") packet.documents[0].layout.styles[2] = []
    }
    const tree = sanitize(packet)
    assert.equal(JSON.stringify(tree).includes(PASSWORD), false)
    if (name === "TEXTAREA" || name === "DIV") assert.ok(JSON.stringify(tree).includes("[redacted]"))
    else assert.deepEqual(tree.children[0].children[0].children, [])
  }
  const empty = nativeSnapshot({ value: "" })
  empty.strings.push("TEXTAREA")
  empty.documents[0].nodes.nodeName[3] = empty.strings.length - 1
  empty.documents[0].nodes.textValue = empty.documents[0].nodes.inputValue
  empty.documents[0].nodes.inputValue = { index: [], value: [] }
  noPassword(sanitize(empty))
  assert.equal(auth.safeFailure("not-an-error"), undefined)
})

test("validated native history viewport mouse and no-argument locator actions dispatch literally", async () => {
  const root = await mkTempRoot("auth-native-commands-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    for (const args of [["go-back"], ["go-forward"], ["reload"], ["resize", "640", "480"], ["mousewheel", "1", "-2"]]) {
      noPassword(await adapter.call(args))
    }
    for (const command of ["click", "dblclick", "check", "uncheck", "hover", "select"]) {
      const snap = await adapter.call(["snapshot"])
      const ref = snap.snapshot.children[0].children[0].children[0].ref
      noPassword(await adapter.call(command === "select" ? [command, ref, "literal"] : [command, ref]))
    }
    assert.ok(native.calls.some(call => call[0] === "goBack"))
    assert.ok(native.calls.some(call => call[0] === "goForward"))
    assert.ok(native.calls.some(call => call[0] === "reload"))
    assert.ok(native.calls.some(call => call[0] === "setViewportSize" && call[1].width === 640))
    assert.ok(native.calls.some(call => call[0] === "wheel" && call[1] === 1 && call[2] === -2))
    assert.ok(native.calls.some(call => call[0] === "selectOption" && call[1] === "literal"))
    await assert.rejects(adapter.call(["resize", "0", "10"]), /AUTH_ARGUMENTS_REFUSED/u)
  } finally { await adapter.close() }
})

test("native action failures retain possible effects and unknown operation failures stay fixed", async () => {
  const root = await mkTempRoot("auth-native-failure-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    const snap = await adapter.call(["snapshot"])
    const ref = snap.snapshot.children[0].children[0].children[0].ref
    native.handles.get(104).click = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["click", ref]), error =>
      error.message.includes("AUTH_ACTION_FAILED") && error.message.includes("may have applied") && !error.message.includes(PASSWORD))
    const pages = native.context.pages
    native.context.pages = () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["tab-list"]), error =>
      error.message.includes("AUTH_OPERATION_FAILED") && !error.message.includes(PASSWORD))
    native.context.pages = pages
    native.page.close = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["tab-close"]), /AUTH_TAB_ACTION_FAILED/u)
  } finally { await adapter.close() }
})

test("owned context closure retries after an untrusted failure and crashed readers refuse reuse", async () => {
  const root = await mkTempRoot("auth-close-retry-")
  const native = fakeDriver()
  const close = native.context.close
  let attempts = 0
  native.context.close = async () => { if (++attempts === 1) throw new Error(PASSWORD); return close() }
  const adapter = adapterFor(native, root)
  await adapter.call(["snapshot"])
  native.page.emit("crash")
  await assert.rejects(adapter.call(["snapshot"]), /AUTH_READER_REFUSED/u)
  await assert.rejects(adapter.close(), error => /AUTH_CLOSE_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
  await adapter.close()
  assert.equal(attempts, 2)
})

test("timeout cleanup failure refuses without losing context-close retry ownership", async () => {
  const root = await mkTempRoot("auth-timeout-close-fail-")
  const native = fakeDriver({ closeError: new Error(PASSWORD) })
  const send = native.cdp.send
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise(resolve => setTimeout(resolve, 40))
    return send(...args)
  }
  const adapter = adapterFor(native, root, 10)
  await assert.rejects(adapter.call(["snapshot", "--save"]), error =>
    error.message.includes("AUTH_TIMEOUT_CLOSE_FAILED") && !error.message.includes(PASSWORD))
  native.context.close = async () => {}
  await new Promise(resolve => setTimeout(resolve, 50))
  await adapter.close()
  assert.deepEqual(fs.readdirSync(root).filter(name => !/^screenshot-/u.test(name)), [], "only the evidence picture is kept")
})

test("missing staged files retain refusal without false artifact cleanup uncertainty", async () => {
  const root = await mkTempRoot("auth-stage-gone-")
  const native = fakeDriver()
  const restore = hookStageWrites(root, file => fs.unlinkSync(file))
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), error =>
      error.message.includes("AUTH_SNAPSHOT_FAILED") && !error.message.includes("AUTH_ARTIFACT_CLEANUP_FAILED"))
    assert.deepEqual(fs.readdirSync(root), [])
  } finally { restore(); await adapter.close() }
})

test("an isolated stage-close failure remains owned through failed close and successful retry", async () => {
  const root = await mkTempRoot("auth-stage-close-only-")
  const native = fakeDriver()
  const original = fs.promises.open
  let allowClose = false
  let descriptor
  let actualClose
  fs.promises.open = async (...args) => {
    const file = await original(...args)
    if (String(args[0]).startsWith(root) && args[1] === "wx") {
      descriptor = file
      actualClose = file.close.bind(file)
      file.close = async () => {
        if (!allowClose) throw new Error(PASSWORD)
        return actualClose()
      }
    }
    return file
  }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_STAGE_CLOSE_FAILED/u)
    await assert.rejects(adapter.close(), error =>
      error.message.includes("AUTH_STAGE_CLOSE_FAILED") && error.message.includes("AUTH_CLOSE_FAILED"))
    allowClose = true
    await adapter.close()
    assert.deepEqual(fs.readdirSync(root), [])
  } finally {
    fs.promises.open = original
    allowClose = true
    if (descriptor && actualClose) await actualClose()
    await adapter.close()
  }
})

function framedDriver() {
  const native = fakeDriver({ packet: framedSnapshot() })
  const send = native.cdp.send
  native.cdp.send = async (method, params) => method === "Page.getFrameTree"
    ? { frameTree: { frame: { id: "main", loaderId: "loader" }, childFrames: [{ frame: { id: "child", parentId: "main", loaderId: "child-loader" } }] } }
    : send(method, params)
  return native
}

test("a page with a child frame reads and saves the frame's content without its fallback or typed values, and a ref in it acts through its owner", async () => {
  const root = await mkTempRoot("auth-tree-child-")
  const native = framedDriver()
  const send = native.cdp.send
  // The browser names each path: the frame owner's in the page, the field's in the frame's document.
  const named = { owner: 107, child: 201 }
  native.cdp.send = async (method, params) => {
    if (method === "DOM.querySelector") { native.calls.push(["cdp", method, params]); return { nodeId: /iframe:nth-of-type\(1\)$/u.test(params.selector) ? 8 : 7 } }
    if (method === "DOM.describeNode") { native.calls.push(["cdp", method, params]); return { node: { backendNodeId: params.nodeId === 8 ? named.owner : 205 } } }
    if (method === "DOM.getDocument") {
      const dom = await send(method, params)
      const owner = (function find(node) { return node.backendNodeId === 107 ? node : (node.children || []).map(find).find(Boolean) })(dom.root)
      // Each bind reads the page, then confirms: a document replaced in between is seen only by the confirmation.
      if (params.pierce && (named.child !== 201 || named.tree) && (named.reads = (named.reads ?? 0) + 1) % 2 === 0) {
        owner.contentDocument.backendNodeId = named.child
        if (named.tree) owner.backendNodeId = named.tree
      }
      return dom
    }
    return send(method, params)
  }
  const adapter = adapterFor(native, root)
  try {
    // Between the read and the action, the owner's path comes to name another iframe, or the frame shows another
    // document: the field at the same path in it is not the one the ref was read in, so nothing is filled there.
    for (const [moved, expected] of [[{ owner: 999 }, "owner"], [{ child: 299 }, "document"], [{ tree: 777 }, "owner gone from the document"]]) {
      const read = await adapter.call(["snapshot"])
      const stale = all(all(read.snapshot).find((node) => node.role === "frame")).find((node) => node.role === "textbox")
      Object.assign(named, moved)
      const confirmations = native.calls.filter((call) => call[1] === "DOM.getDocument").length
      await assert.rejects(adapter.call(["fill", stale.ref, "elsewhere"]), /AUTH_SNAPSHOT_INVALIDATED/u, expected)
      assert.ok(native.calls.filter((call) => call[1] === "DOM.getDocument").length > confirmations)
      assert.equal(native.calls.some((call) => call[0] === "fill"), false, expected)
      Object.assign(named, { owner: 107, child: 201, reads: 0, tree: undefined })
    }
    const result = await adapter.call(["snapshot", "--save"])
    assert.equal(result.framesOmitted, undefined)
    assert.ok(result.text.includes("Main product title"))
    assert.ok(result.text.includes(FRAME_TEXT))
    assert.match(result.text, /^ *- frame/mu)
    const artifact = fs.readFileSync(result.artifact, "utf8")
    assert.ok(artifact.includes(FRAME_TEXT))
    for (const hidden of [FALLBACK_TEXT, FRAME_TYPED, FRAME_EDITED, PASSWORD]) {
      assert.equal(JSON.stringify(result).includes(hidden), false, hidden)
      assert.equal(artifact.includes(hidden), false, hidden)
    }
    const frame = all(result.snapshot).find((node) => node.role === "frame")
    const field = all(frame).find((node) => node.role === "textbox")
    const filled = await adapter.call(["fill", field.ref, "literal"])
    const waits = native.calls.filter((call) => call[0] === "waitForSelector").map((call) => call[1])
    assert.match(waits[0], /iframe:nth-of-type\(1\)$/u, "through the frame's owner")
    assert.equal(waits[1], "css=html:nth-of-type(1) > body:nth-of-type(1) > input:nth-of-type(1)")
    const confirm = native.calls.filter((call) => call[1] === "DOM.querySelector").slice(-2)
    assert.equal(confirm[0][2].nodeId, 1, "the browser confirms the owner's path in the page")
    assert.equal(confirm[1][2].nodeId, 1001, "and the field's path inside the frame's document")
    assert.equal(native.packet.strings[native.packet.documents[1].nodes.inputValue.value[0]], "literal")
    assert.equal(filled.typed.verified, true)
    for (const call of native.calls.filter((call) => call[0] === "dispose")) assert.ok([107, 205].includes(call[1]))
  } finally { await adapter.close() }
})

test("frame and navigation events during a read do not refuse it; a document replaced between the DOM read and the capture is read again", async () => {
  for (const [event, params] of [
    ["Page.frameNavigated", { frame: { id: "child", parentId: "main", loaderId: "next" } }],
    ["Page.frameAttached", { frameId: "child2", parentFrameId: "child" }],
    ["Page.frameDetached", { frameId: "child" }],
    ["Page.frameNavigated", { frame: { id: "main", loaderId: "next" } }],
  ]) {
    const root = await mkTempRoot("auth-child-frame-event-")
    const native = framedDriver()
    const send = native.cdp.send
    let reads = 0
    native.cdp.send = async (method, params2) => {
      if (method === "DOMSnapshot.captureSnapshot" && ++reads === 1) native.cdp.emit(event, params)
      return send(method, params2)
    }
    const adapter = adapterFor(native, root)
    try {
      const result = await adapter.call(["snapshot"])
      assert.equal(result.framesOmitted, undefined)
      assert.ok(result.text.includes(FRAME_TEXT))
    } finally { await adapter.close() }
  }
  for (const [attempts, expected] of [[1, /AUTH_SNAPSHOT_INVALIDATED/u], [undefined, null]]) {
    const native = framedDriver()
    let replaced = 0
    const send = native.cdp.send
    native.cdp.send = async (method, params) => {
      if (method === "DOMSnapshot.captureSnapshot" && ++replaced === 1) navigating(native.packet)
      return send(method, params)
    }
    const adapter = auth.create(native.context, await mkTempRoot("auth-replaced-"), 5000, attempts ? { snapshotAttempts: attempts } : undefined)
    try {
      if (expected) await assert.rejects(adapter.call(["snapshot"]), expected)
      else assert.ok((await adapter.call(["snapshot"])).text.includes(FRAME_TEXT), "the next attempt reads the new document")
    } finally { await adapter.close() }
  }
})

test("a branded empty primary code still reports staged artifact cleanup uncertainty", async () => {
  const root = await mkTempRoot("auth-empty-primary-")
  const native = fakeDriver()
  const restore = hookStageWrites(root, () => { throw auth.fail("") })
  const adapter = adapterFor(native, root)
  const original = fs.promises.unlink
  let attempts = 0
  fs.promises.unlink = async (file) => {
    if (String(file).startsWith(root)) { attempts++; throw new Error(PASSWORD) }
    return original(file)
  }
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), error =>
      error.message.includes("AUTH_OPERATION_FAILED") &&
      error.message.includes("AUTH_ARTIFACT_CLEANUP_FAILED") && !error.message.includes(PASSWORD))
    assert.equal(attempts, 1)
  } finally {
    fs.promises.unlink = original
    restore()
    await adapter.close()
  }
})

test("reader setup and detach failures preserve primary refusal and cleanup uncertainty", async () => {
  const root = await mkTempRoot("auth-reader-primary-")
  const native = fakeDriver({ hook: ({ method }) => {
    if (method === "DOM.enable") throw auth.fail("AUTH_OUTPUT_TOO_LARGE")
  } })
  native.cdp.detach = async () => { throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot"]), error =>
      error.message.includes("AUTH_OUTPUT_TOO_LARGE") &&
      error.message.includes("AUTH_READER_CLEANUP_FAILED") &&
      !error.message.includes(PASSWORD))
    await assert.rejects(adapter.call(["snapshot"]), /AUTH_READER_REFUSED/u)
  } finally { await adapter.close() }
})

test("the native document envelope is validated without reading accessors", async () => {
  const root = await mkTempRoot("auth-envelope-")
  const native = fakeDriver()
  const send = native.cdp.send
  let reads = 0
  native.cdp.send = async (method, params) => {
    if (method === "DOM.getDocument") return Object.defineProperty({}, "root", {
      enumerable: true, get() { reads++; throw new Error(PASSWORD) },
    })
    return send(method, params)
  }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_NATIVE_DATA_INVALID/u)
    assert.equal(reads, 0)
    assert.deepEqual(fs.readdirSync(root), [])
  } finally { await adapter.close() }
})

// A page body: <span>Echo on and off</span><input type=checkbox> next to the fixture's password input.
function labelledPage({ checkbox = "on", spanValue = "Echo on and off", whitespace = " " } = {}) {
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const css = packet.documents[0].layout.styles[0]
  table.parentIndex.push(2, 4, 2, 2)
  table.nodeType.push(1, 3, 1, 3)
  table.nodeName.push(s("SPAN"), s("#text"), table.nodeName[3], s("#text"))
  table.nodeValue.push(-1, s(spanValue), -1, s(whitespace))
  table.backendNodeId.push(105, 106, 107, 108)
  table.attributes.push([], [], checkbox === undefined ? [s("type"), s("checkbox")] : [s("type"), s("checkbox"), s("value"), s(checkbox)], [])
  table.inputValue.index.push(6)
  table.inputValue.value.push(s(checkbox ?? "on"))
  packet.documents[0].layout.nodeIndex.push(4, 5, 6)
  packet.documents[0].layout.styles.push(css.slice(), css.slice(), css.slice())
  return packet
}

test("checkbox markup values and whitespace never become redaction secrets; a typed value that is no secret shows", () => {
  for (const checkbox of ["on", undefined, "yes"]) {
    const text = JSON.stringify(sanitize(labelledPage({ checkbox, spanValue: "Echo on and off, yes" })))
    noPassword(text)
    assert.ok(text.includes("Echo on and off, yes"), "page text keeps its words and spaces")
  }
  const typed = labelledPage({ checkbox: "typed-elsewhere", spanValue: "Echo typed-elsewhere" })
  typed.documents[0].nodes.attributes[6] = [typed.strings.indexOf("type"), typed.strings.indexOf("checkbox")]
  assert.ok(JSON.stringify(sanitize(typed)).includes("typed-elsewhere"), "a value that is no secret is the operator's own and shows")
  const radio = labelledPage({ checkbox: "on", spanValue: "Echo on" })
  radio.strings.push("text")
  radio.documents[0].nodes.attributes[6][1] = radio.strings.length - 1
  assert.ok(JSON.stringify(sanitize(radio)).includes("Echo on"), "a text field's short value shows")
})

test("hidden and button input values are page codes; only a token-looking value in any field is a secret", () => {
  const page = (type, value, spanValue) => {
    const packet = labelledPage({ checkbox: value, spanValue })
    packet.documents[0].nodes.attributes[6] = [packet.strings.indexOf("type"), packet.strings.push(type) - 1]
    return JSON.stringify(sanitize(packet))
  }
  for (const type of ["hidden", "submit", "button", "reset", "image", "HIDDEN"]) {
    assert.ok(page(type, "US", "USB Bluetooth 5.0").includes("USB Bluetooth 5.0"), type + " codes are page content")
    assert.equal(page(type, PASSWORD, "Token " + PASSWORD).includes(PASSWORD), false, type + " copies of a token stay secret")
  }
  for (const type of ["text", "number", "email", "search"]) {
    assert.ok(page(type, "US", "USB Bluetooth").includes("USB"), type + " fields show a short value")
  }
})
// <div style="display:none">US</div><span>USB Bluetooth Dongle</span>: hidden nodes have no layout row, so no computed style.
function hiddenTextPage(divAttributes = []) {
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const css = packet.documents[0].layout.styles[0]
  table.parentIndex.push(2, 4, 2, 6)
  table.nodeType.push(1, 3, 1, 3)
  table.nodeName.push(s("DIV"), s("#text"), s("SPAN"), s("#text"))
  table.nodeValue.push(-1, s("US"), -1, s("USB Bluetooth Dongle"))
  table.backendNodeId.push(105, 106, 107, 108)
  table.attributes.push(divAttributes.map(s), [], [], [])
  packet.documents[0].layout.nodeIndex.push(6, 7)
  packet.documents[0].layout.styles.push(css.slice(), css.slice())
  return packet
}

test("hidden page text inherits its editing mode, so it neither hides as a secret nor redacts visible words", () => {
  const text = JSON.stringify(sanitize(hiddenTextPage()))
  noPassword(text)
  assert.ok(text.includes("USB Bluetooth Dongle"))
  assert.equal(text.includes("\"US\""), false, "hidden text is not on screen, so it is not read")
  for (const attributes of [["contenteditable", ""], ["contenteditable", "true"], ["contenteditable", "plaintext-only"], ["contenteditable", "TRUE"]]) {
    const editable = JSON.stringify(sanitize(hiddenTextPage(attributes)))
    assert.equal(editable.includes("USB"), false, "hidden editable content stays a secret everywhere")
    assert.ok(editable.includes("[redacted]B Bluetooth Dongle"))
  }
  const off = JSON.stringify(sanitize(hiddenTextPage(["contenteditable", "false"])))
  assert.ok(off.includes("USB Bluetooth Dongle"))
  const editingBody = hiddenTextPage()
  editingBody.strings.push("read-write")
  editingBody.documents[0].layout.styles[1][2] = editingBody.strings.length - 1
  assert.equal(JSON.stringify(sanitize(editingBody)).includes("USB"), false, "hidden content of an editable ancestor stays a secret")
  const noAncestor = hiddenTextPage()
  for (const key of ["nodeIndex", "styles", "bounds", "text"]) noAncestor.documents[0].layout[key].splice(0, 2)
  assert.equal(JSON.stringify(sanitize(noAncestor)).includes("\"US\""), false, "without a styled ancestor hidden text stays opaque")
})

test("one node's repeated layout rows must agree", () => {
  const packet = nativeSnapshot()
  const layout = packet.documents[0].layout
  layout.nodeIndex.push(2)
  layout.styles.push(layout.styles[1].slice())
  noPassword(sanitize(packet))
  packet.strings.push("none")
  layout.styles[3][0] = packet.strings.length - 1
  assert.throws(() => sanitize(packet), /AUTH_NATIVE_DATA_INVALID/u)
})

test("nodes the DOM read has but the capture lacks (unslotted, or removed between them) are not read and get no ref", () => {
  const packet = nativeSnapshot()
  const dom = inspectedDOM(packet)
  const body = dom.root.children[0].children[0]
  const host = { nodeType: 1, nodeName: "RELATIVE-TIME", backendNodeId: 130, childNodeCount: 1,
    children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 131, nodeValue: "Nov 9" }],
    shadowRoots: [{ nodeType: 11, nodeName: "#document-fragment", backendNodeId: 132, shadowRootType: "open", children: [] }] }
  body.children.push(host)
  const table = packet.documents[0].nodes
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  table.parentIndex.push(2)
  table.nodeType.push(1)
  table.nodeName.push(s("RELATIVE-TIME"))
  table.nodeValue.push(-1)
  table.backendNodeId.push(130)
  table.attributes.push([])
  let next = 0
  const read = () => auth.prepare(packet, auth.inspect(dom.root), "main", () => ++next)
  noPassword(read().tree)
  host.children.push({ nodeType: 1, nodeName: "INNER-EL", backendNodeId: 134, childNodeCount: 1,
    children: [{ nodeType: 1, nodeName: "INPUT", backendNodeId: 137, children: [] }],
    shadowRoots: [{ nodeType: 11, nodeName: "#document-fragment", backendNodeId: 135, shadowRootType: "open",
      children: [{ nodeType: 3, nodeName: "#text", backendNodeId: 136, nodeValue: "nested" }] }] })
  host.childNodeCount = 2
  host.shadowRoots[0].children.push({ nodeType: 3, nodeName: "#text", backendNodeId: 133, nodeValue: "shadow text" })
  const prepared = read()
  noPassword(prepared.tree)
  const text = JSON.stringify(prepared.tree)
  for (const absent of ["Nov 9", "nested", "shadow text"]) assert.equal(text.includes(absent), false, absent)
  assert.equal(prepared.targets.some((target) => [131, 134, 137].includes(target.id)), false, "nothing the capture lacks has a ref")
  assert.ok(prepared.targets.some((target) => target.id === 104), "the rest of the page keeps its refs")
})

test("a document replaced between the DOM read and the capture is read again, within a bounded number of attempts", async () => {
  for (const [fires, expected] of [[1, "ok"], [4, "ok"], [5, "AUTH_SNAPSHOT_INVALIDATED"]]) {
    const root = await mkTempRoot("auth-retry-")
    const packet = nativeSnapshot()
    const native = fakeDriver({ packet, hook: ({ method, count }) => {
      if (method === "DOMSnapshot.captureSnapshot" && count <= fires) navigating(packet)
    } })
    const adapter = auth.create(native.context, root, 20000)
    try {
      if (expected === "ok") {
        const result = await adapter.call(["snapshot", "--save"])
        noPassword(result)
        assert.equal(fs.readdirSync(root).length, 1, "only the final attempt publishes")
      } else {
        await assert.rejects(adapter.call(["snapshot", "--save"]), /AUTH_SNAPSHOT_INVALIDATED/u)
        assert.deepEqual(fs.readdirSync(root), [])
      }
      const reads = native.calls.filter((call) => call[0] === "cdp" && call[1] === "DOMSnapshot.captureSnapshot").length
      assert.equal(reads, Math.min(fires + 1, 5))
    } finally { await adapter.close() }
  }
  const root = await mkTempRoot("auth-retry-fixed-")
  let snapshots = 0
  const native = fakeDriver({ hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot" && ++snapshots) throw auth.fail("AUTH_FRAME_COVERAGE_REFUSED") } })
  const adapter = auth.create(native.context, root, 5000)
  try {
    await assert.rejects(adapter.call(["snapshot"]), /AUTH_FRAME_COVERAGE_REFUSED/u)
    assert.equal(snapshots, 1, "a coverage verdict is final")
  } finally { await adapter.close() }
})

test("a capture is judged by the native contract alone: native failures are not reinterpreted and a control without its value refuses", async () => {
  const root = await mkTempRoot("auth-stale-pair-")
  const native = fakeDriver({ hook: ({ method, count, cdp }) => {
    if (method === "DOMSnapshot.captureSnapshot" && count === 1) {
      cdp.emit("DOM.childNodeInserted", {})
      throw auth.fail("AUTH_FRAME_COVERAGE_REFUSED")
    }
  } })
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["snapshot"]), /AUTH_FRAME_COVERAGE_REFUSED/u, "a native-call failure is not reinterpreted")
  } finally { await adapter.close() }
  const steady = nativeSnapshot()
  steady.documents[0].nodes.inputValue = { index: [], value: [] }
  const unchanged = adapterFor(fakeDriver({ packet: steady }), root)
  try {
    await assert.rejects(unchanged.call(["snapshot"]), /AUTH_NATIVE_DATA_INVALID/u, "a control the capture has without its value is never guessed")
  } finally { await unchanged.close() }
})

// Teams web: the page removes a <script> from <head> between DOM.getDocument and DOMSnapshot.captureSnapshot,
// and its mutation event reaches the reader only with the next native response.
function lateRemovalDriver({ emits = true } = {}) {
  const native = fakeDriver()
  const send = native.cdp.send
  let documents = 0
  let pending = false
  native.cdp.send = async (method, params) => {
    if (pending && method !== "DOMSnapshot.captureSnapshot") { pending = false; if (emits) native.cdp.emit("DOM.childNodeRemoved", {}) }
    const result = await send(method, params)
    if (method === "DOM.getDocument" && ++documents === 1) {
      result.root.children[0].children.unshift({ nodeId: 900, backendNodeId: 900, nodeType: 1, nodeName: "SCRIPT", localName: "script", nodeValue: "", attributes: [], children: [] })
      pending = true
    }
    return result
  }
  return native
}

test("Teams removing a script between the DOM read and the capture does not stop the read", async () => {
  const root = await mkTempRoot("auth-late-removal-")
  for (const emits of [true, false]) {
    const once = adapterFor(lateRemovalDriver({ emits }), root)
    try { assert.match((await once.call(["snapshot"])).text, /Password/u) } finally { await once.close() }
  }
})

test("a control only the capture has is read without a ref, and its value stays redacted", async () => {
  const root = await mkTempRoot("auth-late-insert-")
  const native = fakeDriver()
  const send = native.cdp.send
  native.cdp.send = async (method, params) => {
    const result = await send(method, params)
    if (method === "DOMSnapshot.captureSnapshot") {
      native.cdp.emit("DOM.childNodeInserted", {})
      const table = result.documents[0].nodes
      table.parentIndex.push(2); table.nodeType.push(1); table.nodeName.push(table.nodeName[3]); table.nodeValue.push(-1)
      table.backendNodeId.push(905); table.attributes.push([])
      result.strings.push("LATE_TYPED_VALUE_679_0000000000000"); table.inputValue.index.push(table.nodeType.length - 1); table.inputValue.value.push(result.strings.length - 1)
      result.documents[0].layout.nodeIndex.push(table.nodeType.length - 1)
      result.documents[0].layout.styles.push(result.documents[0].layout.styles[2].slice())
    }
    return result
  }
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["snapshot"])
    noPassword(result)
    assert.equal(JSON.stringify(result).includes("LATE_TYPED_VALUE_679_0000000000000"), false)
    const fields = all(result.snapshot).filter((node) => node.role === "textbox")
    assert.equal(fields.length, 2)
    assert.equal(fields.filter((node) => node.ref).length, 1, "only the control the DOM read names has a ref")
  } finally { await adapter.close() }
})

test("a ref from an earlier read acts only on its unchanged node, whatever later reads saw", async () => {
  const root = await mkTempRoot("auth-flush-refs-")
  const native = fakeDriver()
  const send = native.cdp.send
  let documents = 0
  native.cdp.send = async (method, params) => {
    const result = await send(method, params)
    // The second snapshot's DOM read has a node its capture lacks.
    if (method === "DOM.getDocument" && params && params.depth === -1 && ++documents === 2) {
      result.root.children[0].children.unshift({ nodeId: 900, backendNodeId: 900, nodeType: 1, nodeName: "SCRIPT", localName: "script", nodeValue: "", attributes: [], children: [] })
    }
    return result
  }
  const adapter = adapterFor(native, root)
  try {
    const first = await adapter.call(["snapshot"])
    const ref = first.text.match(/\[ref=(\w+)\]/u)[1]
    assert.match((await adapter.call(["snapshot"])).text, /Password/u)
    const label = native.packet.documents[0].nodes.attributes[3]
    native.packet.strings.push("Delete everything")
    label[3] = native.packet.strings.length - 1
    await assert.rejects(adapter.call(["click", ref]), /AUTH_SNAPSHOT_INVALIDATED/u, "its own label changed unseen")
    assert.equal(native.calls.some((call) => call[0] === "click"), false, "nothing is clicked")
  } finally { await adapter.close() }
})

// Live pages (Teams web) change somewhere every few milliseconds; a ref is re-resolved when it is used.
function inputRef(snapshot) { return snapshot.snapshot.children[0].children[0].children[0].ref }

test("a ref acts after the page changed elsewhere, but not after its own node changed or the main frame navigated", async () => {
  const root = await mkTempRoot("auth-live-ref-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    let ref = inputRef(await adapter.call(["snapshot"]))
    native.cdp.emit("DOM.childNodeRemoved", {})
    native.cdp.emit("DOM.attributeModified", {})
    await adapter.call(["click", ref])
    assert.equal(native.calls.filter((call) => call[0] === "click").length, 1, "elsewhere changes do not block the action")
    ref = inputRef(await adapter.call(["snapshot"]))
    const attrs = native.packet.documents[0].nodes.attributes[3]
    native.packet.strings.push("highlighted")
    attrs.push(native.packet.strings.indexOf("class") === -1 ? (native.packet.strings.push("class"), native.packet.strings.length - 1) : native.packet.strings.indexOf("class"), native.packet.strings.indexOf("highlighted"))
    await adapter.call(["click", ref])
    assert.equal(native.calls.filter((call) => call[0] === "click").length, 2, "a presentation-only change is not a different element")
    ref = inputRef(await adapter.call(["snapshot"]))
    native.packet.strings.push("Delete everything")
    attrs[3] = native.packet.strings.length - 1
    await assert.rejects(adapter.call(["click", ref]), /AUTH_SNAPSHOT_INVALIDATED/u)
    assert.equal(native.calls.filter((call) => call[0] === "click").length, 2, "its own label changed")
    ref = inputRef(await adapter.call(["snapshot"]))
    const send = native.cdp.send
    native.cdp.send = async (method, params) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main", loaderId: "next", mimeType: "text/html" } } } : send(method, params)
    await assert.rejects(adapter.call(["click", ref]), /AUTH_SNAPSHOT_INVALIDATED/u)
    assert.equal(native.calls.filter((call) => call[0] === "click").length, 2, "the main frame navigated")
  } finally { await adapter.close() }
})

test("when the page changes while the ref binds, the browser must name the same node at its path", async () => {
  for (const [backendNodeId, acts] of [[104, true], [999, false], [0, false]]) {
    const root = await mkTempRoot("auth-live-bind-")
    const native = fakeDriver()
    const send = native.cdp.send
    native.cdp.send = async (method, params) => {
      if (method === "DOM.querySelector") { native.calls.push(["cdp", method, params]); return { nodeId: backendNodeId ? 7 : 0 } }
      if (method === "DOM.describeNode") { native.calls.push(["cdp", method, params]); return { node: { backendNodeId } } }
      return send(method, params)
    }
    const frame = native.page.mainFrame()
    const wait = frame.waitForSelector
    frame.waitForSelector = async (...args) => { native.cdp.emit("DOM.childNodeInserted", {}); return wait(...args) }
    const adapter = adapterFor(native, root)
    try {
      const ref = inputRef(await adapter.call(["snapshot"]))
      if (acts) await adapter.call(["click", ref])
      else await assert.rejects(adapter.call(["click", ref]), /AUTH_SNAPSHOT_INVALIDATED/u)
      assert.equal(native.calls.some((call) => call[0] === "click"), acts)
      assert.ok(native.calls.some((call) => call[0] === "cdp" && call[1] === "DOM.querySelector" && /input:nth-of-type\(1\)$/u.test(call[2].selector)))
      assert.ok(native.calls.some((call) => call[0] === "dispose" && call[1] === 104), "the bound handle is disposed either way")
    } finally { await adapter.close() }
  }
})


test("an element's fingerprint is its name, non-presentation attributes and subtree text, never a child frame's content", () => {
  const el = (name, attributes, children = [], extra = {}) => ({ nodeType: 1, nodeName: name, attributes, children, ...extra })
  const text = (value) => ({ nodeType: 3, nodeName: "#text", nodeValue: value })
  const base = el("BUTTON", ["aria-label", "Cancel", "class", "a"], [text("Cancel")])
  const fp = auth.fingerprint
  assert.equal(fp(base), fp(el("BUTTON", ["aria-label", "Cancel", "class", "b", "style", "x"], [text("Cancel")])), "presentation is ignored")
  assert.notEqual(fp(base), fp(el("BUTTON", ["aria-label", "Delete", "class", "a"], [text("Cancel")])), "a label change is a change")
  assert.notEqual(fp(base), fp(el("BUTTON", ["aria-label", "Cancel"], [text("Delete")])), "a text change is a change")
  assert.equal(fp({ nodeType: 1, nodeName: "DIV" }), fp(el("DIV", [])), "missing attributes and children are empty")
  assert.equal(fp(el("IFRAME", [], [], { contentDocument: { nodeType: 9, nodeName: "#document", children: [text("one")] } })),
    fp(el("IFRAME", [], [], { contentDocument: { nodeType: 9, nodeName: "#document", children: [text("two")] } })), "a child frame is never read")
  const host = (inside, type = "open") => el("DIV", [], [], { shadowRoots: [{ nodeType: 11, nodeName: "#document-fragment", shadowRootType: type, children: [text(inside)] }] })
  assert.notEqual(fp(host("one")), fp(host("two")), "open shadow content counts")
  assert.equal(fp(host("one", "user-agent")), fp(host("two", "user-agent")), "browser-internal trees do not")
})

test("read-back compares whitespace-normalised text and treats a missing value as empty", () => {
  assert.equal(auth.HOLDS({ isContentEditable: false }, ["", "fill"]), true)
  assert.equal(auth.HOLDS({ isContentEditable: false, value: "a  b\n" }, ["a b", "fill"]), true)
  assert.equal(auth.HOLDS({ isContentEditable: true, innerText: "before a b after" }, ["a b", "type"]), true)
  assert.equal(auth.HOLDS({ isContentEditable: true, innerText: "before a b after" }, ["a b", "fill"]), false)
})


test("a rich-text editor's host is a textbox named by its author label, its content and a label repeating it still redacted", () => {
  const find = (node, role) => node.role === role ? node : (node.children || []).map((child) => find(child, role)).find(Boolean)
  for (const [label, shown] of [["Type a message", "Type a message"], [PASSWORD, "[redacted]"]]) {
    const packet = editingSnapshot()
    packet.strings.push("aria-label", label)
    packet.documents[0].nodes.attributes[3] = [packet.strings.length - 2, packet.strings.length - 1]
    const tree = sanitize(packet)
    const box = find(tree, "textbox")
    assert.ok(box, "the editing host is a textbox")
    assert.equal(box.name, shown)
    noPassword(tree)
  }
  const nested = editingSnapshot()
  const tree = sanitize(nested)
  assert.equal(JSON.stringify(tree).match(/"textbox"/gu).length, 1, "only the editing host, not its editable children")
  assert.equal(find(sanitize(editingSnapshot("read-only")), "textbox"), undefined, "read-only content is not a textbox")
})

// A rich-text editor: an editable DIV (the host) holding an editable P, both refs in the snapshot.
function editorPacket() {
  const packet = editingSnapshot()
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const document = packet.documents[0]
  const nodes = document.nodes
  nodes.parentIndex.push(3); nodes.nodeType.push(1); nodes.nodeName.push(s("P")); nodes.nodeValue.push(-1)
  nodes.backendNodeId.push(106); nodes.attributes.push([])
  document.layout.nodeIndex.push(5)
  document.layout.styles.push(document.layout.styles[3].slice())
  document.layout.bounds.push([0, 0, 100, 20]); document.layout.text.push(-1)
  return packet
}
function browserNames(native, byTag) {
  const send = native.cdp.send
  native.cdp.send = async (method, params) => {
    if (method === "DOM.querySelector") { native.calls.push(["cdp", method, params]); return { nodeId: 7, selector: params.selector } }
    if (method === "DOM.describeNode") { native.calls.push(["cdp", method, params]); return { node: { backendNodeId: byTag(native.calls.filter((c) => c[1] === "DOM.querySelector").at(-1)[2].selector) } } }
    return send(method, params)
  }
}

test("keys typed at a node inside a rich-text editor go to its editing host, chosen from the snapshot and confirmed by the browser", async () => {
  const root = await mkTempRoot("auth-editor-")
  const native = fakeDriver({ packet: editorPacket() })
  browserNames(native, (selector) => /div:nth-of-type\(1\)$/u.test(selector) ? 104 : /p:nth-of-type\(1\)$/u.test(selector) ? 106 : 0)
  native.handles.get(104).evaluate = async (fn, arg) => fn(pageNode(native.focus, native.handles.get(104), { tagName: "DIV", isContentEditable: true, innerText: "typed text" }), arg)
  const adapter = adapterFor(native, root)
  const paragraphRef = (snapshot) => snapshot.text.match(/- generic \[ref=(\w+)\]\n\s*$/u)?.[1] ?? snapshot.text.match(/\[ref=(\w+)\]/gu).at(-1).match(/e\d+/u)[0]
  try {
    let snapshot = await adapter.call(["snapshot"])
    assert.match(snapshot.text, /- textbox \[ref=e\d+\]/u, "the host is a textbox")
    const result = await adapter.call(["type", paragraphRef(snapshot), "typed text"])
    assert.deepEqual(result.typed, { verified: true })
    assert.deepEqual(native.calls.filter((call) => call[0] === "focus").map((call) => call[1]), [104], "it focuses the host")
    const keys = native.calls.filter((call) => call[0] === "keys")
    assert.ok(keys.every((call) => call[1] === 104), "the keys go to the host it focused")
    assert.equal(keys.map((call) => call[2]).join(""), "typed text")
    assert.match(native.calls.filter((call) => call[0] === "waitForSelector").at(-1)[1], /div:nth-of-type\(1\)$/u, "bound at the host")
    assert.ok(native.calls.some((call) => call[0] === "cdp" && call[1] === "DOM.querySelector"), "the browser confirms the host")
    snapshot = await adapter.call(["snapshot"])
    await adapter.call(["click", paragraphRef(snapshot)])
    assert.match(native.calls.filter((call) => call[0] === "waitForSelector").at(-1)[1], /p:nth-of-type\(1\)$/u, "a click acts on the node it names")
  } finally { await adapter.close() }
})

test("an editing host that the browser no longer names at its path, or that is no longer an ancestor, takes no keys", async () => {
  for (const variant of ["moved", "detached"]) {
    const root = await mkTempRoot("auth-editor-refuse-")
    const packet = editorPacket()
    const native = fakeDriver({ packet })
    // "moved": the browser names another node at the host's path. "detached": it names the host correctly, so only
    // the ancestor check can stop the keys, before anything is bound.
    browserNames(native, (selector) => variant === "moved" ? 999 : /div:nth-of-type\(1\)$/u.test(selector) ? 104 : 106)
    const adapter = adapterFor(native, root)
    try {
      const snapshot = await adapter.call(["snapshot"])
      const ref = snapshot.text.match(/\[ref=(\w+)\]/gu).at(-1).match(/e\d+/u)[0]
      if (variant === "detached") packet.documents[0].nodes.parentIndex[5] = 2
      const before = native.calls.length
      await assert.rejects(adapter.call(["fill", ref, "x"]), /AUTH_SNAPSHOT_INVALIDATED/u)
      assert.equal(native.calls.some((call) => call[0] === "fill"), false)
      if (variant === "detached") {
        const after = native.calls.slice(before)
        assert.equal(after.some((call) => call[0] === "waitForSelector" || call[1] === "DOM.querySelector"), false, "refused before binding")
      }
    } finally { await adapter.close() }
  }
})

test("read-back is a strict verdict: a page that answers anything but true reports unverified", async () => {
  const root = await mkTempRoot("auth-readback-")
  const native = fakeDriver()
  native.handles.get(104).evaluate = async () => "true"
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["fill", inputRef(await adapter.call(["snapshot"])), "x"])
    assert.deepEqual(result.typed, { verified: false })
  } finally { await adapter.close() }
})


// A page keeps markup it does not show (a hidden error template, say "Oops, unknown error!"), which must not read as
// if the page showed it.
function templatePage(display = "none", visibility = "visible") {
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  table.parentIndex.push(2, 4, 2, 6, 2, 8, 9)
  table.nodeType.push(1, 3, 1, 3, 1, 1, 3)
  table.nodeName.push(s("DIV"), s("#text"), s("SECTION"), s("#text"), s("DIV"), s("SPAN"), s("#text"))
  table.nodeValue.push(-1, s("Shown words"), -1, s("Oops, unknown error!"), -1, -1, s("Contents child"))
  table.backendNodeId.push(105, 106, 107, 108, 109, 110, 111)
  table.attributes.push([], [], [], [], [], [], [])
  const css = layout.styles[0]
  const row = (index, styles) => { layout.nodeIndex.push(index); layout.styles.push(styles); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1) }
  row(4, css.slice()); row(5, css.slice())
  // The template: either no layout at all (display: none) or laid out but hidden.
  if (display !== "none") { row(6, [s(display), s(visibility), css[2]]); row(7, [s(display), s(visibility), css[2]]) }
  // display: contents has no box of its own, yet its children show.
  row(9, css.slice()); row(10, css.slice())
  return packet
}

test("text and elements the page does not show are not read, while hidden controls stay redacted", () => {
  for (const [display, visibility] of [["none", "visible"], ["block", "hidden"], ["block", "collapse"]]) {
    const tree = sanitize(templatePage(display, visibility))
    const text = JSON.stringify(tree)
    noPassword(text)
    assert.equal(text.includes("Oops"), false, `${display}/${visibility} template text is not read`)
    assert.equal(text.includes("section"), false, "an element holding nothing shown is left out")
    assert.ok(text.includes("Shown words"))
    assert.ok(text.includes("Contents child"), "display: contents children still show")
  }
})

// A page the browser never rendered: its root element has no layout row, so no node in it has a mode or a box.
function unrenderedPage() {
  const packet = nativeSnapshot()
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const document = packet.documents[0]
  document.nodes = {
    parentIndex: [-1, 0, 1, 2, 3, 2], nodeType: [9, 1, 1, 1, 3, 1],
    nodeName: ["#document", "HTML", "BODY", "P", "#text", "INPUT"].map(s),
    nodeValue: [-1, -1, -1, -1, s("Visible paragraph words"), -1], backendNodeId: [101, 102, 103, 104, 105, 106],
    attributes: [[], [], [], [], [], [s("type"), s("password")]],
    inputValue: { index: [5], value: [s(PASSWORD)] }, textValue: { index: [], value: [] }, shadowRootType: { index: [], value: [] },
    contentDocumentIndex: { index: [], value: [] }, inputChecked: { index: [] }, optionSelected: { index: [] }, isClickable: { index: [] },
  }
  document.layout = { nodeIndex: [0], styles: [[]], bounds: [[0, 0, 0, 0]], text: [-1], stackingContexts: { index: [] } }
  return packet
}

function prepareOf(packet) {
  let next = 0
  return auth.prepare(packet, auth.inspect(inspectedDOM(packet).root), "main", () => ++next)
}

test("a page that has not rendered reads as not rendered, not as a tree of redacted nodes", () => {
  const page = prepareOf(unrenderedPage())
  assert.deepEqual(page.tree, { role: "document", visible: false, children: [{ role: "text", text: "[not rendered]" }] })
  assert.equal(page.unrendered, true)
  assert.deepEqual(page.targets, [])
  const text = JSON.stringify(page.tree)
  assert.equal(text.includes(PASSWORD), false, "a typed value under the page stays scrubbed")
  assert.equal(text.includes("Visible paragraph"), false, "text that is not rendered is not read")
  assert.equal(text.includes("[redacted]"), false)
})

test("a frame whose page has not rendered shows not rendered in the frame, while the top page reads normally", () => {
  const packet = framedSnapshot()
  packet.documents[1].layout = { nodeIndex: [0], styles: [[]], bounds: [[0, 0, 0, 0]], text: [-1], stackingContexts: { index: [] } }
  const page = prepareOf(packet)
  assert.equal(page.unrendered, false)
  assert.equal(page.frames, 0, "a frame that was read is not counted as left out")
  const frame = all(page.tree).find((node) => node.role === "frame")
  assert.deepEqual(frame.children, [{ role: "document", visible: false, children: [{ role: "text", text: "[not rendered]" }] }])
  const text = JSON.stringify(page.tree)
  noPassword(text)
  assert.ok(text.includes("Main product title"))
  for (const hidden of [FRAME_TEXT, FALLBACK_TEXT, FRAME_TYPED, FRAME_EDITED]) assert.equal(text.includes(hidden), false)
})

test("a root element that is display: contents is not taken for an unrendered page", () => {
  const packet = unrenderedPage()
  const css = ["block", "visible", "read-only"].map((value) => { packet.strings.push(value); return packet.strings.length - 1 })
  packet.documents[0].layout = { nodeIndex: [0, 2, 3, 4], styles: [[], css, css, css], bounds: [[0, 0, 0, 0], [0, 0, 1, 1], [0, 0, 1, 1], [0, 0, 1, 1]], text: [-1, -1, -1, -1], stackingContexts: { index: [] } }
  const page = prepareOf(packet)
  assert.equal(page.unrendered, false)
  const text = JSON.stringify(page.tree)
  noPassword(text)
  assert.equal(text.includes("[not rendered]"), false)
})

test("a snapshot of a page that has not rendered says so in its hint, and find keeps that hint", async () => {
  const root = await mkTempRoot("auth-not-rendered-")
  const adapter = adapterFor(fakeDriver({ packet: unrenderedPage() }), root)
  try {
    const snapshot = await adapter.call(["snapshot"])
    assert.match(snapshot.hint, /^This page has not rendered anything yet \(its root element has no layout\)/u)
    assert.match(snapshot.hint, /\["wait","2"\], then \["snapshot"\] again\.$/u)
    assert.match(snapshot.text, /\[not rendered\]/u)
    const found = await adapter.call(["find", "Visible"])
    assert.equal(found.hint, snapshot.hint)
  } finally { await adapter.close() }
})


test("wait pauses for seconds or milliseconds, or until text shows or goes, and returns a fresh snapshot", async () => {
  const root = await mkTempRoot("auth-native-wait-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root, 8000)
  try {
    let started = Date.now()
    const timed = await adapter.call(["wait", "1"])
    assert.ok(Date.now() - started >= 950, "a number up to 60 is seconds")
    assert.equal(timed.waited.seconds, 1)
    assert.ok(timed.snapshot.children[0].children[0].children[0].ref, "the snapshot's refs are usable")
    started = Date.now()
    assert.equal((await adapter.call(["wait", "300"])).waited.seconds, 0.3, "a larger number is milliseconds")
    assert.ok(Date.now() - started < 950)
    assert.equal((await adapter.call(["wait", "--time", "0.2"])).waited.seconds, 0.2)
    assert.ok((await adapter.call(["wait"])).waited.seconds > 0, "a bare wait pauses briefly")
    const found = await adapter.call(["wait", "password"])
    assert.deepEqual(found.waited, { text: "password", found: true }, "text matches names case-insensitively")
    assert.equal((await adapter.call(["wait", "--text", "Password"])).waited.found, true)
    assert.equal((await adapter.call(["wait", "--gone", "Loading"])).waited.found, true, "text that is gone is found gone at once")
    assert.equal((await adapter.call(["wait", "--text", "-1"])).waited.found, false, "text that starts with - follows --text")
    // Text that never comes gives the last snapshot, not a refusal, within half the command time.
    started = Date.now()
    const missing = await adapter.call(["wait", "never shows"])
    assert.equal(missing.waited.found, false)
    assert.match(missing.hint, /snapshot/u)
    assert.ok(Date.now() - started >= 3900 && Date.now() - started < 7000)
    const ref = missing.snapshot.children[0].children[0].children[0].ref
    await adapter.call(["click", ref])
    for (const args of [["wait", "0"], ["wait", "61000"], ["wait", "-1"], ["wait", ""], ["wait", "--time", "x"], ["wait", "--text", ""], ["wait", "--bogus", "x"], ["wait", "--text"], ["wait", "a".repeat(201)], ["wait", "   "]]) {
      await assert.rejects(adapter.call(args), /AUTH_ARGUMENTS_REFUSED.*wait/u, JSON.stringify(args))
    }
  } finally { await adapter.close() }
})

// A wait that runs out polls for half the command's time, and the diagnosis and its picture need the rest: 2 s left a loaded runner
// too little (#855).
const WAIT_OUT_MS = 6000

test("wait keeps waiting through a page that is still changing, and a closed context refuses it", async () => {
  const root = await mkTempRoot("auth-native-wait-churn-")
  let churn = 3
  const native = fakeDriver({
    hook: ({ method, cdp }) => { if (method === "DOMSnapshot.captureSnapshot" && churn-- > 0) cdp.emit("DOM.childNodeCountUpdated", {}) },
  })
  const adapter = adapterFor(native, root, 8000)
  try {
    assert.equal((await adapter.call(["wait", "--text", "password"])).waited.found, true)
    assert.equal(native.calls.filter((call) => call[1] === "DOMSnapshot.captureSnapshot").length, 1, "a busy page is read at once")
  } finally { await adapter.close() }
  await assert.rejects(adapter.call(["wait", "1"]), /AUTH_CONTEXT_REFUSED.*browser_context/u)
  const loading = nativeSnapshot()
  const stuck = fakeDriver({ packet: loading, hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") navigating(loading) } })
  const busy = adapterFor(stuck, await mkTempRoot("auth-native-wait-stuck-"), WAIT_OUT_MS)
  try {
    await assert.rejects(busy.call(["wait", "password"]), /AUTH_SNAPSHOT_INVALIDATED.*wait/u, "a page that never finishes loading is reported at the deadline")
  } finally { await busy.close() }
  const broken = fakeDriver({ hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") throw new Error(PASSWORD) } })
  const failing = adapterFor(broken, await mkTempRoot("auth-native-wait-broken-"), 8000)
  try {
    const started = Date.now()
    await assert.rejects(failing.call(["wait", "password"]), error => !error.message.includes(PASSWORD) && /^AUTH_/u.test(error.message))
    assert.ok(Date.now() - started < 2000, "a refusal that waiting cannot fix is reported at once")
  } finally { await failing.close() }
})

test("wait for text to go reports when it stays", async () => {
  const root = await mkTempRoot("auth-native-wait-gone-")
  const adapter = adapterFor(fakeDriver(), root, 6000)
  try {
    const stays = await adapter.call(["wait", "--gone", "Password"])
    assert.deepEqual(stays.waited, { text: "Password", found: false })
    assert.match(stays.hint, /did not go within 3 s/u)
  } finally { await adapter.close() }
})

// A request as a page reports it: its frame is the main frame when `main` is set, and it fails with `errorText` when given.
function requestOn(native, url, { type = "xhr", main = false, errorText } = {}) {
  return { url: () => url, resourceType: () => type, isNavigationRequest: () => main, frame: () => native.page.mainFrame(), failure: () => (errorText ? { errorText } : null) }
}

test("a wait that never finds its text says why, with evidence: hosts and codes, console counts and a picture, and no page text or query", async () => {
  const root = await mkTempRoot("auth-not-ready-")
  const native = fakeDriver()
  native.page.url = () => "https://app.example.test/work/item?token=QUERY_SECRET_688"
  // Time enough after the wait for a picture on a busy runner: the picture only gets what is left of the command's time.
  const adapter = adapterFor(native, root, 4000)
  try {
    const broken = requestOn(native, "https://cdn.example.test/app.js?key=REQUEST_QUERY_688", { type: "script", errorText: "net::ERR_CONNECTION_RESET" })
    native.page.emit("request", broken)
    native.page.emit("requestfailed", broken)
    native.page.emit("request", requestOn(native, "https://files.example.test/doc/PATH_SECRET_688", { type: "fetch" }))
    native.page.emit("console", { type: () => "error", text: () => "CONSOLE_TEXT_688" })
    native.page.emit("console", { type: () => "warning", text: () => "CONSOLE_TEXT_688" })
    native.page.emit("pageerror", new Error("PAGE_ERROR_TEXT_688"))
    const missing = await adapter.call(["wait", "never shows"])
    const { diagnosis } = missing
    assert.equal(missing.waited.found, false)
    assert.equal(diagnosis.url, "https://app.example.test/work/item")
    assert.equal(diagnosis.status, null)
    assert.deepEqual(diagnosis.network.failed, [{ host: "cdn.example.test", type: "script", code: "net_error" }])
    assert.deepEqual(diagnosis.network.pending.map(({ host, type }) => ({ host, type })), [{ host: "files.example.test", type: "fetch" }])
    assert.deepEqual(diagnosis.console, { errors: 1, warnings: 1, pageErrors: 1 })
    assert.equal(diagnosis.signIn, false)
    assert.equal(path.dirname(diagnosis.screenshot), root)
    assert.ok(fs.existsSync(diagnosis.screenshot), "the picture is kept")
    assert.match(missing.hint, /Probably network requests are still pending or failing for cdn\.example\.test, files\.example\.test; /u)
    assert.match(missing.hint, /friction_add with \{"error_code":"auth_page_not_ready"\}/u)
    const shown = JSON.stringify([diagnosis, missing.hint])
    for (const secret of ["QUERY_SECRET_688", "REQUEST_QUERY_688", "PATH_SECRET_688", "CONSOLE_TEXT_688", "PAGE_ERROR_TEXT_688", "token=", "?"]) {
      assert.equal(shown.includes(secret), false, secret)
    }
  } finally { await adapter.close() }
})

test("a page on a sign-in host is waiting on a sign-in redirect, and the hint says so", async () => {
  const root = await mkTempRoot("auth-not-ready-signin-")
  const native = fakeDriver()
  native.page.url = () => "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=SIGNIN_QUERY_688"
  const adapter = adapterFor(native, root, WAIT_OUT_MS)
  try {
    native.page.emit("request", requestOn(native, native.page.url(), { type: "document", main: true }))
    const missing = await adapter.call(["wait", "never shows"])
    assert.equal(missing.diagnosis.signIn, true)
    assert.equal(missing.diagnosis.url, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize")
    assert.match(missing.hint, /Probably the page was waiting on a sign-in redirect; /u)
    assert.match(missing.hint, /complete sign-in in the person's own browser, then open a new context/u)
    assert.equal(JSON.stringify(missing.diagnosis).includes("SIGNIN_QUERY_688"), false)
    native.page.url = () => "https://app.example.test/work"
    native.page.emit("request", requestOn(native, "https://github.com/login?return_to=SIGNIN_QUERY_688", { type: "document", main: true }))
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.signIn, true, "the last main navigation was to a sign-in page")
    native.page.emit("request", requestOn(native, "https://app.example.test/work", { type: "document", main: true }))
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.signIn, false)
  } finally { await adapter.close() }
})

test("a diagnosis shows a host or path that looks like an address or token as redacted, and a main document's failure or status", async () => {
  const root = await mkTempRoot("auth-not-ready-redact-")
  const native = fakeDriver()
  native.page.url = () => "https://app.example.test/mail/user@example.test/"
  const adapter = adapterFor(native, root, WAIT_OUT_MS)
  try {
    const blocked = requestOn(native, "https://0123456789abcdef0123456789abcdef.example.test/x", { type: "xhr", errorText: "net::ERR_BLOCKED_BY_CLIENT" })
    native.page.emit("request", blocked)
    native.page.emit("requestfailed", blocked)
    const missing = await adapter.call(["wait", "never shows"])
    assert.equal(missing.diagnosis.url, "https://app.example.test/[redacted]")
    assert.deepEqual(missing.diagnosis.network.failed, [{ host: "[redacted]", type: "xhr", code: "blocked" }])
    const main = requestOn(native, "https://app.example.test/work", { type: "document", main: true })
    native.page.emit("request", main)
    native.page.emit("response", { request: () => main, status: () => 503 })
    native.page.emit("requestfinished", main)
    const failing = await adapter.call(["wait", "never shows"])
    assert.equal(failing.diagnosis.status, 503)
    assert.match(failing.hint, /Probably the page's main document returned HTTP 503; /u)
  } finally { await adapter.close() }
})

test("a timed-out command keeps a picture and its diagnosis before its context closes, and names them in the failure", async () => {
  const root = await mkTempRoot("auth-timeout-evidence-")
  const native = fakeDriver()
  native.page.url = () => "https://app.example.test/work"
  const send = native.cdp.send
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise(resolve => setTimeout(resolve, 80))
    return send(...args)
  }
  const adapter = adapterFor(native, root, 20)
  native.page.emit("request", requestOn(native, "https://cdn.example.test/app.js", { type: "script" }))
  await assert.rejects(adapter.call(["snapshot", "--save"]), error => {
    const shot = native.calls.find(call => call[0] === "page.screenshot")[1].path
    return error.message.startsWith("AUTH_TIMEOUT: desk-web: browser command: ") &&
      error.message.includes(`; evidence kept before the close: screenshot ${shot}; `) &&
      error.message.includes("pending requests cdn.example.test; ") && error.message.endsWith(".")
  })
  const order = native.calls.map(call => call[0])
  assert.ok(order.indexOf("page.screenshot") !== -1 && order.indexOf("page.screenshot") < order.indexOf("context.close"), "the picture is taken before the close")
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(fs.readdirSync(root).every(name => /^screenshot-[0-9a-f-]{36}\.png$/u.test(name)), "only the picture is kept, no staged snapshot")
  await adapter.close()
})

test("a picture that hangs cannot hold a timed-out context open past its bound, and one that arrives late is removed", async () => {
  // The command's own read stays open until the test ends it, so the command times out without a clock race; ending it
  // by failure leaves no staged file for a slow disk to finish after close() starts.
  function heldFirstRead(driver) {
    let end
    const held = new Promise((_, reject) => { end = () => reject(new Error("read ended")) })
    const send = driver.cdp.send
    let first = true
    driver.cdp.send = async (...args) => {
      if (args[0] === "DOMSnapshot.captureSnapshot" && first) { first = false; await held }
      return send(...args)
    }
    return end
  }
  const drained = () => new Promise(resolve => setImmediate(resolve))

  const root = await mkTempRoot("auth-timeout-hung-")
  const native = fakeDriver()
  native.page.screenshot = () => new Promise(() => {})
  const endRead = heldFirstRead(native)
  const adapter = auth.create(native.context, root, 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(adapter.call(["snapshot", "--save"]), error => /^AUTH_TIMEOUT: .*; evidence kept before the close: no screenshot was kept; /u.test(error.message))
  assert.ok(native.calls.some(call => call[0] === "context.close"), "the context closed, though the picture never finished")
  endRead()
  await drained()
  await adapter.close()

  const late = fakeDriver()
  let arrive
  const arriving = new Promise(resolve => { arrive = resolve })
  let written
  const wrote = new Promise(resolve => { written = resolve })
  late.page.screenshot = async (options) => {
    await arriving
    fs.writeFileSync(options.path, "FAKE_PNG")
    written()
  }
  const endLateRead = heldFirstRead(late)
  const lateRoot = await mkTempRoot("auth-timeout-late-")
  const slow = auth.create(late.context, lateRoot, 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(slow.call(["snapshot", "--save"]), error => /no screenshot was kept/u.test(error.message))
  endLateRead()
  await drained()
  arrive()
  await wrote
  for (const giveUp = Date.now() + 10000; fs.readdirSync(lateRoot).length && Date.now() < giveUp;) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(fs.readdirSync(lateRoot), [], "a picture that arrives after its bound is removed")
  await slow.close()
})

test("a diagnosis reads an unusual address, request type or event as a plain value and never fails on it", async () => {
  const root = await mkTempRoot("auth-not-ready-odd-")
  const native = fakeDriver()
  native.page.url = () => "http://app.example.test:8080/work"
  const adapter = adapterFor(native, root, WAIT_OUT_MS)
  try {
    const unparsed = requestOn(native, "not an address", { type: "beacon" })
    native.page.emit("request", unparsed)
    native.page.emit("requestfailed", unparsed)
    for (const errorText of ["net::ERR_ABORTED", "net::ERR_ABORTED"]) {
      const inline = requestOn(native, "data:image/png;base64,AAAA", { type: "image", errorText })
      native.page.emit("request", inline)
      native.page.emit("requestfailed", inline)
    }
    const slow = requestOn(native, "https://slow.example.test/api", { errorText: "net::ERR_TIMED_OUT" })
    native.page.emit("request", slow)
    native.page.emit("requestfailed", slow)
    const detached = { ...requestOn(native, "https://detached.example.test/x"), isNavigationRequest: () => { throw new Error("frame detached") } }
    native.page.emit("request", detached)
    const fine = requestOn(native, "https://fine.example.test/data")
    native.page.emit("request", fine)
    native.page.emit("response", { request: () => fine, status: () => 200 })
    native.page.emit("requestfinished", fine)
    const stranger = requestOn(native, "https://stranger.example.test/x")
    native.page.emit("response", { request: () => stranger, status: () => 500 })
    native.page.emit("requestfinished", stranger)
    native.page.emit("console", { type: () => "log", text: () => "LOG_TEXT_849" })
    const first = await adapter.call(["wait", "never shows"])
    assert.equal(first.diagnosis.url, "http://app.example.test:8080/work")
    assert.deepEqual(first.diagnosis.network.failed, [
      { host: "unknown", type: "other", code: "net_error" },
      { host: "data", type: "image", code: "aborted" },
      { host: "slow.example.test", type: "xhr", code: "timeout" },
    ], "one entry per host, type and code, oldest first; a request finished with HTTP 200 or never seen is not a failure")
    assert.deepEqual(first.diagnosis.network.pending.map(({ host }) => host), ["detached.example.test"], "a request whose frame is gone counts as a plain request")
    assert.equal(first.diagnosis.status, null, "a request's frame that cannot be read is not the main document")
    assert.deepEqual(first.diagnosis.console, { errors: 0, warnings: 0, pageErrors: 0 }, "a log line is not counted")
    assert.equal(JSON.stringify(first.diagnosis).includes("LOG_TEXT_849"), false)

    native.page.url = () => "about:blank"
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.url, "about:", "only the scheme of an address that is not a web page")
    native.page.url = () => "not an address"
    const unknown = await adapter.call(["wait", "never shows"])
    assert.equal(unknown.diagnosis.url, "unknown")
    assert.equal(unknown.diagnosis.signIn, false)
  } finally { await adapter.close() }
})

test("a wait whose reads were slow still answers within the command's time, giving up the picture rather than the diagnosis", async () => {
  const root = await mkTempRoot("auth-not-ready-budget-")
  const native = fakeDriver()
  native.page.screenshot = () => new Promise(() => {})
  const send = native.cdp.send
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise(resolve => setTimeout(resolve, 300))
    return send(...args)
  }
  const adapter = adapterFor(native, root, 2000)
  try {
    const missing = await adapter.call(["wait", "never shows"])
    assert.equal(missing.waited.found, false)
    assert.equal(missing.diagnosis.screenshot, null)
    assert.match(missing.hint, /no screenshot was kept/u)
  } finally { await adapter.close() }
})

test("a diagnosis keeps only the last 200 requests a page made", async () => {
  const root = await mkTempRoot("auth-not-ready-recent-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root, WAIT_OUT_MS)
  try {
    const finished = Array.from({ length: 201 }, (_, index) => requestOn(native, `https://done${index}.example.test/x`, { errorText: "net::ERR_FAILED" }))
    for (const request of finished) {
      native.page.emit("request", request)
      native.page.emit("requestfailed", request)
    }
    const waiting = Array.from({ length: 201 }, (_, index) => requestOn(native, `https://wait${index}.example.test/x`))
    for (const request of waiting) native.page.emit("request", request)
    // The oldest pending request was dropped to keep 200: its failure arrives with nothing left to record.
    native.page.emit("requestfailed", waiting[0])
    const { diagnosis } = await adapter.call(["wait", "never shows"])
    assert.deepEqual(diagnosis.network.failed.map(({ host }) => host), Array.from({ length: 10 }, (_, index) => `done${191 + index}.example.test`))
    assert.deepEqual(diagnosis.network.pending.map(({ host }) => host), Array.from({ length: 10 }, (_, index) => `wait${191 + index}.example.test`))
    assert.equal(diagnosis.network.failed.some(({ host }) => host === "wait0.example.test"), false, "a dropped request's failure is not recorded")
  } finally { await adapter.close() }
})

test("a main document that never arrived, or a page whose scripts failed, is named as the likely cause", async () => {
  const root = await mkTempRoot("auth-not-ready-main-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root, WAIT_OUT_MS)
  try {
    const main = requestOn(native, "https://app.example.test/work", { type: "document", main: true, errorText: "net::ERR_NAME_NOT_RESOLVED" })
    native.page.emit("request", main)
    native.page.emit("requestfailed", main)
    const missing = await adapter.call(["wait", "never shows"])
    assert.equal(missing.diagnosis.mainFailed, "net_error")
    assert.match(missing.hint, /Probably the page's main document did not arrive \(net_error\); /u)
  } finally { await adapter.close() }

  const scripted = fakeDriver()
  scripted.page.screenshot = async () => { throw new Error("SCREENSHOT_FAILED_849") }
  const failing = adapterFor(scripted, await mkTempRoot("auth-not-ready-scripts-"), WAIT_OUT_MS)
  try {
    scripted.page.emit("console", { type: () => "error", text: () => "CONSOLE_TEXT_849" })
    const missing = await failing.call(["wait", "never shows"])
    assert.equal(missing.diagnosis.screenshot, null, "a picture that fails is not kept")
    assert.equal(missing.diagnosis.screenshotSkipped, true)
    assert.match(missing.hint, /Probably the page's scripts reported errors; .*; no screenshot was kept; /u)
    assert.equal(JSON.stringify(missing).includes("SCREENSHOT_FAILED_849"), false)
  } finally { await failing.close() }
})

test("wait caps poll sleeps to the remaining deadline or stuck budget so an early wake or slow read never sleeps into AUTH_TIMEOUT (#2745)", async () => {
  function withVirtualClock(run) {
    const originalNow = Date.now
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    let clock = 100000
    let nextId = 1
    const timers = new Map()
    const delays = []
    Date.now = () => clock
    globalThis.setTimeout = (fn, ms = 0) => {
      const id = nextId++
      const requested = Math.max(0, Number(ms) || 0)
      delays.push(requested)
      timers.set(id, { id, at: clock + requested, fn })
      return id
    }
    globalThis.clearTimeout = (id) => { timers.delete(id) }
    const flush = () => new Promise((resolve) => originalSetTimeout(resolve, 0))
    const api = {
      advance(ms) {
        clock += ms
        for (const timer of Array.from(timers.values()).sort((a, b) => a.at - b.at || a.id - b.id)) {
          if (timer.at <= clock && timers.delete(timer.id)) timer.fn()
        }
      },
      now: () => clock,
      delays,
      async step(earlyBy = 0) {
        await flush()
        let earliest = null
        for (const timer of timers.values()) {
          if (!earliest || timer.at < earliest.at || (timer.at === earliest.at && timer.id < earliest.id)) earliest = timer
        }
        assert.ok(earliest, "expected a pending timer")
        timers.delete(earliest.id)
        const target = Math.max(clock, earliest.at - earlyBy)
        if (target > clock) clock = target
        earliest.fn()
        await flush()
      },
    }
    return Promise.resolve().then(() => run(api)).finally(() => {
      timers.clear()
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    })
  }

  // 1. Reproduces Windows #2745: a 2 s command whose 1 s poll timer wakes 1 ms before Date.now() reaches the deadline
  //    must sleep only the remaining 1 ms instead of another full 1000 ms into AUTH_TIMEOUT.
  await withVirtualClock(async (clock) => {
    const scripted = fakeDriver()
    const newSession = scripted.context.newCDPSession
    scripted.context.newCDPSession = async (...args) => { clock.advance(2); return newSession(...args) }
    scripted.page.screenshot = async () => { throw new Error("SCREENSHOT_FAILED_2745") }
    const failing = adapterFor(scripted, await mkTempRoot("auth-wait-cap-early-"), 2000)
    try {
      scripted.page.emit("console", { type: () => "error", text: () => "CONSOLE_TEXT_2745" })
      const start = clock.now()
      const pending = failing.call(["wait", "never shows"])
      await clock.step(1)
      await clock.step()
      const missing = await pending
      assert.equal(missing.waited.found, false)
      assert.match(missing.hint, /Probably the page's scripts reported errors; .*; no screenshot was kept; /u)
      assert.equal(clock.now() - start, 1000)
      assert.deepEqual(clock.delays, [2000, 998, 1, 800])
    } finally { await failing.close() }
  })

  // 2. Command setup time and a slow poll count against the wait deadline and the diagnosis screenshot budget.
  await withVirtualClock(async (clock) => {
    let captures = 0
    const native = fakeDriver({
      hook: ({ method }) => {
        if (method === "DOMSnapshot.captureSnapshot") {
          captures++
          if (captures === 1) clock.advance(700)
          else if (captures === 2) clock.advance(300)
        }
      },
    })
    const newSession = native.context.newCDPSession
    native.context.newCDPSession = async (...args) => { clock.advance(200); return newSession(...args) }
    const adapter = adapterFor(native, await mkTempRoot("auth-wait-cap-slow-"), 2000)
    try {
      const start = clock.now()
      const pending = adapter.call(["wait", "never shows"])
      await clock.step()
      const missing = await pending
      assert.equal(missing.waited.found, false)
      assert.equal(clock.now() - start, 1300)
      assert.deepEqual(clock.delays, [2000, 100, 500])
      const shot = native.calls.find((call) => call[0] === "page.screenshot")
      assert.equal(shot[1].timeout, 500, "screenshot timeout accounts for setup and slow reads against the command budget")
    } finally { await adapter.close() }
  })

  // 3. A stuck wait caps its final poll sleep to the remaining stuckMs instead of sleeping a full second past it.
  await withVirtualClock(async (clock) => {
    const native = fakeDriver()
    const adapter = auth.create(native.context, await mkTempRoot("auth-wait-cap-stuck-"), 40000, { snapshotAttempts: 1, stuckMs: 1500 })
    try {
      const start = clock.now()
      const pending = adapter.call(["wait", "never shows"])
      await clock.step()
      await clock.step()
      const stuck = await pending
      assert.equal(stuck.waited.found, false)
      assert.equal(stuck.waited.stuck.seconds, 1.5)
      assert.equal(clock.now() - start, 1500)
      assert.deepEqual(clock.delays.slice(0, 3), [40000, 1000, 500])
    } finally { await adapter.close() }
  })

  // 4. Retried snapshot invalidations (!last) still cap their sleep to the wait deadline and report AUTH_SNAPSHOT_INVALIDATED.
  await withVirtualClock(async (clock) => {
    const loading = nativeSnapshot()
    const stuck = fakeDriver({ packet: loading, hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") navigating(loading) } })
    const newSession = stuck.context.newCDPSession
    stuck.context.newCDPSession = async (...args) => { clock.advance(2); return newSession(...args) }
    const busy = adapterFor(stuck, await mkTempRoot("auth-wait-cap-invalidated-"), 2000)
    try {
      const start = clock.now()
      const rejection = assert.rejects(busy.call(["wait", "password"]), /AUTH_SNAPSHOT_INVALIDATED.*wait/u)
      await clock.step(1)
      await clock.step()
      await rejection
      assert.equal(clock.now() - start, 1000)
      assert.deepEqual(clock.delays, [2000, 998, 1])
    } finally { await busy.close() }
  })
})

test("a wait that ends on a sign-in page with no password box says to choose the account, as signIn does", async () => {
  const native = fakeDriver({ packet: nativeSnapshot({ type: "text", value: "" }) })
  native.page.url = () => "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
  const adapter = adapterFor(native, await mkTempRoot("auth-not-ready-choose-"), WAIT_OUT_MS)
  try {
    const missing = await adapter.call(["wait", "never shows"])
    // The hint and signIn agree: this page has asked for nothing only the person can give, so neither sends the agent away.
    assert.match(missing.hint, /Probably the page was waiting on a sign-in redirect that has asked for no password or code yet; /u)
    assert.equal(missing.signIn.state, "choose_account")
    assert.ok(missing.hint.endsWith(missing.signIn.keepWorking))
    assert.doesNotMatch(missing.hint, /complete sign-in in the person's own browser/u)
  } finally { await adapter.close() }
})

test("a timed-out command's evidence names the main document's status, failed hosts with their codes and a sign-in redirect", async () => {
  const root = await mkTempRoot("auth-timeout-evidence-signin-")
  const native = fakeDriver()
  native.page.url = () => "https://login.microsoftonline.com/common/oauth2/authorize?client_id=SIGNIN_QUERY_849"
  const send = native.cdp.send
  native.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise(resolve => setTimeout(resolve, 80))
    return send(...args)
  }
  const adapter = adapterFor(native, root, 20)
  const main = requestOn(native, native.page.url(), { type: "document", main: true })
  native.page.emit("request", main)
  native.page.emit("response", { request: () => main, status: () => 200 })
  const blocked = requestOn(native, "https://cdn.example.test/app.js", { type: "script", errorText: "net::ERR_BLOCKED_BY_CLIENT" })
  native.page.emit("request", blocked)
  native.page.emit("requestfailed", blocked)
  await assert.rejects(adapter.call(["snapshot", "--save"]), error =>
    error.message.includes("; main document status 200; failed requests cdn.example.test blocked; ") &&
    error.message.includes("; sign-in redirect yes.") && !error.message.includes("SIGNIN_QUERY_849"))
  await adapter.close()
})

test("a command that times out before its tab was read keeps what evidence it can, and none when there is no tab or it cannot be read", async () => {
  // A new tab that opens only after the command's time: the command times out with its old tab still selected.
  const hang = function () { return new Promise(resolve => setTimeout(() => resolve(this.pages()[0]), 100)) }
  const settle = () => new Promise(resolve => setTimeout(resolve, 150))
  const unread = fakeDriver()
  unread.context.newPage = hang
  const before = auth.create(unread.context, await mkTempRoot("auth-timeout-unread-"), 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(before.call(["tab-new"]), error =>
    /^AUTH_TIMEOUT: .*; evidence kept before the close: no screenshot was kept; main document status none; /u.test(error.message))
  assert.equal(unread.calls.some(call => call[0] === "page.screenshot"), false, "a tab with no reader is not pictured")
  await settle()
  await before.close()

  const empty = fakeDriver()
  empty.context.pages = () => []
  empty.context.newPage = hang
  const none = auth.create(empty.context, await mkTempRoot("auth-timeout-no-tab-"), 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(none.call(["tab-new"]), error => /^AUTH_TIMEOUT: /u.test(error.message) && !error.message.includes("evidence kept"))
  await settle()
  await none.close()

  const unreadable = fakeDriver()
  unreadable.context.newPage = hang
  unreadable.page.url = () => { throw new Error("TARGET_CLOSED_849") }
  const broken = auth.create(unreadable.context, await mkTempRoot("auth-timeout-unreadable-"), 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(broken.call(["tab-new"]), error =>
    /^AUTH_TIMEOUT: /u.test(error.message) && !error.message.includes("evidence kept") && !error.message.includes("TARGET_CLOSED_849"))
  assert.ok(unreadable.calls.some(call => call[0] === "context.close"), "the context still closes")
  await settle()
  await broken.close()
})

test("a picture reported late with no file written is let go without an error", async () => {
  const late = fakeDriver()
  late.page.screenshot = async () => { await new Promise(resolve => setTimeout(resolve, 150)) }
  const send = late.cdp.send
  late.cdp.send = async (...args) => {
    if (args[0] === "DOMSnapshot.captureSnapshot") await new Promise(resolve => setTimeout(resolve, 80))
    return send(...args)
  }
  const root = await mkTempRoot("auth-timeout-late-unwritten-")
  const slow = auth.create(late.context, root, 20, { snapshotAttempts: 1, evidenceMs: 50 })
  await assert.rejects(slow.call(["snapshot", "--save"]), error => /no screenshot was kept/u.test(error.message))
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.deepEqual(fs.readdirSync(root), [])
  await slow.close()
})

test("press with only a key presses it on whatever has focus", async () => {
  const root = await mkTempRoot("auth-native-key-")
  const native = fakeDriver()
  native.page.keyboard = { press: async (...args) => native.calls.push(["keyboard.press", ...args]) }
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["press", "Enter"])
    assert.ok(native.calls.some(call => call[0] === "keyboard.press" && call[1] === "Enter"))
    assert.equal(result.actionMayHaveApplied, true)
    assert.ok(result.snapshot)
    await adapter.call(["press", "Shift+Tab"])
    await assert.rejects(adapter.call(["press", ""]), /AUTH_ARGUMENTS_REFUSED/u)
    await adapter.call(["press", " "])
    assert.ok(native.calls.some(call => call[0] === "keyboard.press" && call[1] === " "), "a space is a key like any other")
    native.page.keyboard.press = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["press", "Enter"]), error => /AUTH_ACTION_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
  } finally { await adapter.close() }
})

test("every failure says what to do instead, a command mine lacks is unknown rather than refused, and a script's own error comes back", async () => {
  const root = await mkTempRoot("auth-native-hints-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    for (const command of ["evaluate", "wait-for", "constructor"]) {
      await assert.rejects(adapter.call([command, "document.title"]), error => {
        assert.match(error.message, /^AUTH_COMMAND_UNKNOWN: /u)
        for (const word of ["snapshot", "wait", "goto", "click", "fill", "press", "reload", "eval", "run-code"]) assert.ok(error.message.includes(word), word)
        return true
      })
    }
    native.page.evaluateHandle = async () => { throw new Error("boom: the script's own words") }
    await assert.rejects(adapter.call(["eval", "() => nope()"]), /AUTH_SCRIPT_FAILED: .*The script said: boom: the script's own words/u)
    await assert.rejects(adapter.call(["click", "e999"]), /AUTH_TARGET_REFUSED.*\["snapshot"\]/u)
  } finally { await adapter.close() }
  for (const code of auth.FAILURE_CODES) {
    const message = auth.fail(code).message
    assert.ok(message.startsWith(`${code}: desk-web: `), code)
    assert.ok(message.includes(`; to file a bug with its evidence, call friction_add with {"error_code":"${code.toLowerCase()}"}; `), code)
  }
  assert.match(auth.fail("AUTH_SOMETHING_NEW").message, /^AUTH_SOMETHING_NEW: desk-web: browser command: .*; to look further, .*; to file a bug with its evidence/u, "an unlisted code still gets the general advice")
})

test("a timed-out command and a covered control say what probably happened, how to look further, the call that reports them, and how to keep working", () => {
  const timeout = auth.fail("AUTH_TIMEOUT", true).message
  assert.ok(timeout.includes("the command ran out of time"), "the probable cause")
  assert.ok(timeout.includes(", and the action may have applied and its output was refused; "), "the probable cause, when the action may have applied")
  assert.ok(timeout.includes("; to look further, open a new context with browser_context, then [\"snapshot\"]; "), "how to look further")
  assert.ok(timeout.includes(`; to file a bug with its evidence, call friction_add with {"error_code":"auth_timeout"}; `), "the call that reports it")
  assert.ok(timeout.endsWith("; start again from the page you were on; keep waits under a minute."), "how to keep working")
  const covered = auth.fail("AUTH_ACTION_COVERED").message
  assert.ok(covered.includes("is probably covering that control"), "the probable cause")
  assert.ok(covered.includes("; to look further, run [\"find\",\"<text>\"] to see what covers it; "), "how to look further")
  assert.ok(covered.includes(`; to file a bug with its evidence, call friction_add with {"error_code":"auth_action_covered"}; `), "the call that reports it")
  assert.ok(covered.endsWith("; this context is still open; press [\"press\",\"Escape\"] or click what covers it, then act on a fresh ref from [\"snapshot\"]."), "how to keep working")
  for (const message of [timeout, covered]) assert.deepEqual(vagueFailuresIn(message), [])
})

test("a browser failure line is the Ouro AX problem line that deskFailure writes, with desk-web as its tool", () => {
  for (const [code, applied] of [["AUTH_TIMEOUT", true], ["AUTH_ACTION_COVERED", false], ["AUTH_CONTEXT_REFUSED", false]]) {
    const { thing, probably, look, keepWorking } = auth.FAILURES[code]
    const line = deskFailure({
      code: code.toLowerCase(), thing, look, keepWorking,
      probably: applied ? `${probably}, and the action may have applied and its output was refused` : probably
    })
    assert.equal(auth.fail(code, applied).message, `${code}: ${line.replace(/^desk:/u, "desk-web:")}`, code)
  }
})

test("a small page that reads as an error gets reload advice; a large page that mentions one does not", async () => {
  const root = await mkTempRoot("auth-native-error-page-")
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  packet.strings.push("#text", "Oops, unknown error!")
  table.parentIndex.push(2); table.nodeType.push(3); table.nodeName.push(packet.strings.length - 2)
  table.nodeValue.push(packet.strings.length - 1); table.backendNodeId.push(105); table.attributes.push([])
  layout.nodeIndex.push(4); layout.styles.push(layout.styles[0].slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1)
  const native = fakeDriver({ packet })
  const adapter = adapterFor(native, root)
  try {
    const small = await adapter.call(["snapshot"])
    assert.match(small.hint, /\["reload"\].*\["wait"/u)
    packet.strings.push("x".repeat(30000))
    table.nodeValue[4] = packet.strings.length - 1
    assert.equal((await adapter.call(["snapshot"])).hint, undefined)
  } finally { await adapter.close() }
})

// Chrome lays out neither a dropdown's options nor any option's text, so a shown select keeps them readable.
function selectPage({ selectShown = true, optionCss = null } = {}) {
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  table.parentIndex.push(2, 4, 5, 4, 7, 7, 8, 2, 11)
  table.nodeType.push(1, 1, 3, 1, 1, 3, 3, 1, 3)
  table.nodeName.push(s("SELECT"), s("OPTION"), s("#text"), s("OPTGROUP"), s("OPTION"), s("#text"), s("#text"), s("P"), s("#text"))
  table.nodeValue.push(-1, -1, s("Apple"), -1, -1, s("Group text"), s("Banana"), -1, s("Hidden paragraph"))
  table.backendNodeId.push(105, 106, 107, 108, 109, 110, 111, 112, 113)
  table.attributes.push([s("aria-label"), s("Fruit")], [], [], [], [], [], [], [], [])
  const css = layout.styles[0]
  if (selectShown) { layout.nodeIndex.push(4); layout.styles.push(css.slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1) }
  if (optionCss) { layout.nodeIndex.push(8); layout.styles.push([s(optionCss), css[1], css[2]]); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1) }
  return packet
}

test("a shown select keeps its options readable though they have no layout, and nothing else unlaid is read", () => {
  const text = JSON.stringify(sanitize(selectPage()))
  noPassword(text)
  for (const label of ["Apple", "Banana", "Group text"]) assert.ok(text.includes(label), label)
  assert.equal(text.includes("Hidden paragraph"), false)
  assert.equal(JSON.stringify(sanitize(selectPage({ selectShown: false }))).includes("Apple"), false, "a hidden select's options are not read")
  assert.equal(JSON.stringify(sanitize(selectPage({ optionCss: "none" }))).includes("Banana"), false, "an option styled away is not read")
})

const g = (ref, children = [], extra = {}) => ({ role: "generic", ...(ref ? { ref } : {}), ...extra, children })
const t = (text) => ({ role: "text", text })

test("the text agents read leaves out unnamed wrappers but keeps every name, text and ref that holds something", () => {
  const tree = { role: "document", children: [g("e1", [g("e2", [g("e3", [g(null, [t("Inbox")])])]), g("e4", []), g(null, []),
    g("e5", [g("e6", [t("Alpha")]), g("e7", [t("Beta")])]), g(null, [g("e8", [t("One")]), g("e9", [t("Two")])]),
    { role: "textbox", ref: "e10", name: "Type a message", children: [t("[redacted]")] }, g("e11", [], { name: "Close" })])] }
  const { text, left } = auth.renderText(tree)
  assert.equal(left, 0)
  assert.equal(auth.renderText({ role: "document", children: [g(null, [g(null, [t("Loose")])])] }).text, "- document\n  - text: \"Loose\"")
  assert.equal(text, [
    "- document",
    "  - generic [ref=e1]",
    "    - generic [ref=e3]: \"Inbox\"",
    "    - generic [ref=e5]",
    "      - generic [ref=e6]: \"Alpha\"",
    "      - generic [ref=e7]: \"Beta\"",
    "    - generic [ref=e8]: \"One\"",
    "    - generic [ref=e9]: \"Two\"",
    "    - textbox [ref=e10] \"Type a message\"",
    "      - text: \"[redacted]\"",
    "    - generic [ref=e11] \"Close\"",
  ].join("\n"))
})

test("past the budget, controls and named lines stay, then text in page order, and the rest is counted", () => {
  const rows = Array.from({ length: 2000 }, (_, i) => g(`e${i + 100}`, [t(`Message ${i} ${"x".repeat(40)}`)]))
  const tree = { role: "document", children: [g("e1", [...rows, { role: "textbox", ref: "e9", name: "Type a message", children: [] }])] }
  const { text, left } = auth.renderText(tree)
  assert.ok(text.length <= auth.TEXT_BUDGET, String(text.length))
  assert.ok(left > 1000)
  assert.ok(text.includes("Message 0 "), "page order keeps the start")
  assert.ok(text.includes("textbox [ref=e9] \"Type a message\""), "a control at the end still shows")
  assert.ok(text.length > auth.TEXT_BUDGET * 0.9, "the budget is used")
  assert.match(text, /\u2026 \d+ lines left out/u)
  // Controls spread down the whole page leave a marker between almost every pair of kept lines; those count too.
  const nest = (depth, inner) => depth ? g(`n${depth}-${inner.ref}`, [inner, g(`m${depth}-${inner.ref}`, [t("x")])]) : inner
  const items = Array.from({ length: 3000 }, (_, i) => nest(12, g(`e${i + 5000}`, [g(`w${i}`, [t(`Message ${i}`)]), { role: "button", ref: `b${i}`, name: "More", children: [] }])))
  const spread = auth.renderText({ role: "document", children: items })
  assert.ok(spread.text.length <= auth.TEXT_BUDGET && spread.text.length > auth.TEXT_BUDGET * 0.9, String(spread.text.length))
  assert.ok((spread.text.match(/Message \d+/gu) || []).length > 50, "named buttons do not crowd out the text")
  assert.ok(spread.left > 0 && spread.text.includes("\u2026"))
  const long = auth.renderText({ role: "document", children: [t("y".repeat(50000))] })
  assert.ok(long.text.length < 4100 && long.text.includes("\u2026"), "one long text is cut short")
  const named = auth.renderText({ role: "document", children: [{ role: "button", ref: "e1", name: "n".repeat(30000), children: [] }] })
  assert.ok(named.text.length < 4100 && named.text.includes("button [ref=e1]"), "one long name is cut short, not dropped")
})

test("find and snapshot --interactive narrow a snapshot whose refs stay usable", async () => {
  const root = await mkTempRoot("auth-native-views-")
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  table.parentIndex.push(2, 4, 2, 6); table.nodeType.push(1, 3, 1, 3)
  table.nodeName.push(s("DIV"), s("#text"), s("DIV"), s("#text")); table.nodeValue.push(-1, s("Ari (You)"), -1, s("Someone else"))
  table.backendNodeId.push(105, 106, 107, 108); table.attributes.push([], [], [], [])
  for (const index of [4, 5, 6, 7]) { layout.nodeIndex.push(index); layout.styles.push(layout.styles[0].slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1) }
  const native = fakeDriver({ packet })
  const adapter = adapterFor(native, root)
  try {
    const found = await adapter.call(["find", "(you)"])
    assert.equal(found.matches, 1)
    assert.ok(found.text.includes("Ari (You)"))
    assert.equal(found.text.includes("Someone else"), false)
    assert.ok(found.text.includes("document"), "what contains a match is shown")
    noPassword(found)
    const none = await adapter.call(["find", "nothing like this"])
    assert.equal(none.matches, 0)
    const interactive = await adapter.call(["snapshot", "--interactive"])
    assert.ok(interactive.text.includes("textbox") && interactive.text.includes("Ari (You)"))
    noPassword(interactive)
    const ref = interactive.text.match(/generic \[ref=(e\d+)\]: "Ari \(You\)"/u)[1]
    await adapter.call(["click", ref])
    assert.ok(native.calls.some(call => call[0] === "click"))
    for (const args of [["find", " "], ["find", "a".repeat(201)], ["snapshot", "--everything"]]) await assert.rejects(adapter.call(args), /AUTH_ARGUMENTS_REFUSED/u)
  } finally { await adapter.close() }
})

test("find and wait match visible text with unusual spacing or split across elements, once each", async () => {
  const root = await mkTempRoot("auth-native-split-")
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const add = (parent, type, name, value, backend) => {
    const at = table.parentIndex.length
    table.parentIndex.push(parent); table.nodeType.push(type); table.nodeName.push(s(name))
    table.nodeValue.push(value === null ? -1 : s(value)); table.backendNodeId.push(backend); table.attributes.push([])
    layout.nodeIndex.push(at); layout.styles.push(layout.styles[0].slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1)
    return at
  }
  const nbsp = add(2, 1, "DIV", null, 201)
  add(nbsp, 3, "#text", "Ari\u00a0Mendelow", 202)
  const lines = add(2, 1, "P", null, 203)
  add(lines, 3, "#text", "\n      Grace\n    Hopper\n", 204)
  const card = add(2, 1, "DIV", null, 205)
  const first = add(card, 1, "SPAN", null, 206)
  add(first, 3, "#text", "Linus", 207)
  add(card, 3, "#text", " ", 208)
  const last = add(card, 1, "SPAN", null, 209)
  add(last, 3, "#text", "Torvalds", 210)
  const adapter = adapterFor(fakeDriver({ packet }), root)
  try {
    const nbspFound = await adapter.call(["find", "Ari Mendelow"])
    assert.equal(nbspFound.matches, 1)
    assert.ok(nbspFound.text.includes("Ari\u00a0Mendelow"), "the line that holds the name is shown")
    const newlineFound = await adapter.call(["find", "grace   hopper"])
    assert.equal(newlineFound.matches, 1)
    assert.ok(newlineFound.text.includes("Grace"), "a name broken across lines is found")
    const split = await adapter.call(["find", "Linus Torvalds"])
    assert.equal(split.matches, 1, "a name split across two spans counts once")
    assert.ok(split.text.includes("\"Linus\"") && split.text.includes("\"Torvalds\""), "the split text is shown")
    assert.equal((await adapter.call(["find", "Linus"])).matches, 1, "a name inside one span still counts once")
    const waited = await adapter.call(["wait", "Linus Torvalds"])
    assert.equal(waited.waited.found, true)
    const hidden = await adapter.call(["find", "FAKE_PROPERTY"])
    assert.equal(hidden.matches, 0, "a redacted value is not found through the text around it")
    noPassword(hidden)
  } finally { await adapter.close() }
})

test("a page too long to read in one reply says how to see the rest, in every view", async () => {
  const root = await mkTempRoot("auth-native-long-")
  const packet = nativeSnapshot()
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
  const div = s("DIV"), textName = s("#text")
  for (let i = 0; i < 1200; i++) {
    const at = table.parentIndex.length
    table.parentIndex.push(2, at); table.nodeType.push(1, 3); table.nodeName.push(div, textName)
    table.nodeValue.push(-1, s(`Message ${i} ${"z".repeat(40)}`)); table.backendNodeId.push(1000 + 2 * i, 1001 + 2 * i); table.attributes.push([], [])
    for (const index of [at, at + 1]) { layout.nodeIndex.push(index); layout.styles.push(layout.styles[0].slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1) }
  }
  const adapter = adapterFor(fakeDriver({ packet }), root, 20000)
  try {
    for (const args of [["snapshot"], ["find", "Message"], ["snapshot", "--interactive"]]) {
      const result = await adapter.call(args)
      assert.ok(result.text.length <= auth.TEXT_BUDGET, `${args}: ${result.text.length}`)
      assert.match(result.hint, /left out.*\["find"/u, String(args))
      assert.match(result.text, /\u2026 \d+ lines left out$/u, "the end that did not fit is counted")
      if (args[0] !== "find") assert.ok(result.text.includes("textbox"), "the control is kept")
      noPassword(result)
    }
  } finally { await adapter.close() }
})

test("refs from the last three reads stay usable, and older ones are refused", async () => {
  const root = await mkTempRoot("auth-native-ref-reads-")
  const native = fakeDriver()
  const adapter = adapterFor(native, root)
  try {
    const first = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0].ref
    await adapter.call(["find", "password"])
    await adapter.call(["wait", "--text", "password"])
    await adapter.call(["click", first])
    assert.ok(native.calls.some(call => call[0] === "click"), "a ref from three reads ago still acts")
    const second = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0].ref
    for (let i = 0; i < 3; i++) await adapter.call(["snapshot"])
    await assert.rejects(adapter.call(["click", second]), /AUTH_TARGET_REFUSED.*last 3 reads/u)
    await assert.rejects(adapter.call(["click", first]), /AUTH_TARGET_REFUSED/u)
    // A wait that polls many times counts as one read, and its unseen polls leave no refs behind.
    const held = (await adapter.call(["find", "password"])).text.match(/\[ref=(e\d+)\]/u)[1]
    const before = Math.max(...JSON.stringify(await adapter.call(["snapshot"])).match(/e\d+/gu).map(ref => Number(ref.slice(1))))
    const polled = await adapter.call(["wait", "never shows"])
    assert.equal(polled.waited.found, false)
    await adapter.call(["click", held])
    const returned = polled.snapshot.children[0].children[0].children[0].ref
    assert.ok(Number(returned.slice(1)) > before + 1, "the wait read the page more than once")
    await adapter.call(["click", returned])
    const kept = new Set(JSON.stringify(polled.snapshot).match(/e\d+/gu))
    for (let ref = before + 1; ref < Number(returned.slice(1)); ref++) {
      if (kept.has(`e${ref}`)) continue
      await assert.rejects(adapter.call(["click", `e${ref}`]), /AUTH_TARGET_REFUSED/u, `poll ref e${ref} is not kept`)
    }
  } finally { await adapter.close() }
})

test("a wait whose read fails for good leaves none of its polls' refs behind", async () => {
  const root = await mkTempRoot("auth-native-wait-fails-")
  let failing = false
  let reads = 0
  const native = fakeDriver({ hook: ({ method }) => {
    if (failing && method === "DOMSnapshot.captureSnapshot" && ++reads > 2) throw auth.fail("AUTH_OUTPUT_TOO_LARGE")
  } })
  const adapter = auth.create(native.context, root, 8000, ONCE)
  try {
    const before = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0].ref
    failing = true
    await assert.rejects(adapter.call(["wait", "never shows"]), /AUTH_OUTPUT_TOO_LARGE/u)
    failing = false
    const after = (await adapter.call(["snapshot"])).snapshot.children[0].children[0].children[0].ref
    for (let ref = Number(before.slice(1)) + 1; ref < Number(after.slice(1)) - 3; ref++) {
      await assert.rejects(adapter.call(["click", `e${ref}`]), /AUTH_TARGET_REFUSED/u, `e${ref}`)
    }
  } finally { await adapter.close() }
})

test("a navigation whose page is still loading reports that it went through and how to read the page", async () => {
  const root = await mkTempRoot("auth-native-loading-")
  let loading = false
  const packet = nativeSnapshot()
  const native = fakeDriver({ packet, hook: ({ method, cdp }) => {
    if (method === "DOMSnapshot.captureSnapshot") cdp.emit("DOM.childNodeCountUpdated", {})
    if (loading && method === "DOMSnapshot.captureSnapshot") navigating(packet)
  } })
  const adapter = adapterFor(native, root)
  try {
    assert.ok((await adapter.call(["mousewheel", "0", "10"])).snapshot, "a page that is only busy is read")
    loading = true
    for (const args of [["goto", "https://synthetic.invalid/next"], ["reload"], ["go-back"], ["go-forward"]]) {
      const result = await adapter.call(args)
      assert.equal(result.navigated, true, String(args))
      assert.match(result.hint, /\["wait"/u)
      assert.equal(result.change, "navigated", String(args))
      assert.match(result.changeNote, new RegExp(`^The ${args[0]} navigated: the page is now https://app\\.example\\.test/\\S*, still loading\\.$`, "u"))
      assert.match(result.page.url, /^https:\/\/app\.example\.test\//u, "a navigation that was not read still says where the tab is")
    }
    await assert.rejects(adapter.call(["mousewheel", "0", "10"]), /AUTH_SNAPSHOT_INVALIDATED.*wait/u, "other actions still refuse an unread page")
    loading = false
    assert.ok((await adapter.call(["goto", "https://synthetic.invalid/"])).snapshot, "a settled page is read as before")
  } finally { await adapter.close() }
})

// Stream's player and transcript, Teams' panes: another site's document in its own process, under an IFRAME the main
// document names by frame id. The frame's page repeats the tab's password, and the main page echoes the frame's field.
const OOP_TEXT = "STREAM_TRANSCRIPT_679"
const OOP_TYPED = "OOP_TYPED_VALUE_679_0000000000000"
function outOfProcess() {
  const main = nativeSnapshot()
  const away = nativeSnapshot({ value: OOP_TYPED, type: "text" })
  const add = (packet, parent, type, name, value, id, attrs = []) => {
    const s = (text) => { packet.strings.push(text); return packet.strings.length - 1 }
    const document = packet.documents[0]
    document.nodes.parentIndex.push(parent)
    document.nodes.nodeType.push(type)
    document.nodes.nodeName.push(s(name))
    document.nodes.nodeValue.push(value === undefined ? -1 : s(value))
    document.nodes.backendNodeId.push(id)
    document.nodes.attributes.push(attrs.map(s))
    document.layout.nodeIndex.push(document.nodes.nodeType.length - 1)
    document.layout.styles.push(document.layout.styles[0].slice())
    document.layout.bounds.push([0, 0, 100, 20])
    document.layout.text.push(-1)
    return document.nodes.nodeType.length - 1
  }
  add(main, 2, 1, "IFRAME", undefined, 107, ["title", "Stream player"])
  add(main, add(main, 2, 1, "P", undefined, 108), 3, "#text", "Sent " + OOP_TYPED, 109)
  away.strings.push("oop")
  away.documents[0].frameId = away.strings.length - 1
  away.documents[0].nodes.backendNodeId = [301, 302, 303, 304]
  add(away, add(away, 2, 1, "P", undefined, 305), 3, "#text", OOP_TEXT + " " + PASSWORD, 306)
  return { packet: main, outside: { packet: away, owner: 107 } }
}

test("a screenshot of a tab with an out-of-process frame is taken and reports the scrubbed page", async () => {
  const root = await mkTempRoot("auth-oopif-shot-")
  const { packet, outside } = outOfProcess()
  const native = fakeDriver({ packet, outside })
  const adapter = adapterFor(native, root)
  try {
    const shot = await adapter.call(["screenshot"])
    assert.ok(fs.existsSync(shot.screenshot))
    assert.equal(JSON.stringify(shot).includes(OOP_TYPED), false)
  } finally { await adapter.close() }
})

test("a screenshot keeps the picture when part of the page cannot be read, and names the part whose secrets may show", async () => {
  const shoot = async (native) => {
    const adapter = adapterFor(native, await mkTempRoot("auth-unread-shot-"))
    try {
      const shot = await adapter.call(["screenshot"])
      assert.ok(fs.existsSync(shot.screenshot), "the picture is kept")
      assert.equal(JSON.stringify(shot).includes(PASSWORD), false)
      return shot
    } finally { await adapter.close() }
  }
  assert.equal((await shoot(fakeDriver(outOfProcess()))).blurNote, undefined, "a page read whole needs no note")

  // A frame whose read fails, and one whose own session does not start.
  for (const failing of ["DOMSnapshot.captureSnapshot", "DOM.enable"]) {
    const native = fakeDriver(outOfProcess())
    const send = native.oop.send
    native.oop.send = async (method, params) => { if (method === failing) throw new Error(PASSWORD); return send(method, params) }
    const { blurNote } = await shoot(native)
    assert.equal(blurNote, "Keep this picture private until you have looked at it. A password, code or token may show unblurred in a part Desk did not read: the frame at https://frame.example.test/part-0.")
  }

  // Token marks that could not be made in a frame that is still there; one that has gone needs no note.
  for (const gone of [false, true]) {
    const native = fakeDriver(outOfProcess())
    const frames = native.page.frames()
    frames[1].evaluate = async () => { if (gone) native.page.frames = () => [frames[0]]; throw new Error(PASSWORD) }
    const { blurNote } = await shoot(native)
    if (gone) assert.equal(blurNote, undefined)
    else assert.match(blurNote, /did not read: the frame at/u)
  }

  // The main page itself.
  const unread = fakeDriver({ hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") throw new Error(PASSWORD) } })
  const shot = await shoot(unread)
  assert.match(shot.blurNote, /did not read: this page\.$/u)
  assert.deepEqual(shot.page, { url: "https://app.example.test/work" })
})

test("every picture with a frame whose session cannot start says so, after a snapshot or another picture too", async () => {
  for (const before of [["snapshot"], ["screenshot"]]) {
    const failing = outOfProcess()
    failing.outside.hook = ({ method }) => { if (method === "DOM.enable") throw new Error(PASSWORD) }
    const native = fakeDriver(failing)
    const adapter = adapterFor(native, await mkTempRoot("auth-shot-unread-"))
    try {
      await adapter.call(before)
      for (let again = 0; again < 2; again++) assert.match((await adapter.call(["screenshot"])).blurNote, /did not read: the frame at/u)
      native.context.newCDPSession = async () => { throw new Error("Target closed") }
      assert.match((await adapter.call(["screenshot"])).blurNote, /did not read: the frame at/u, "no session for another reason than sharing the tab's")
    } finally { await adapter.close() }
  }
})

test("the picture kept from a timed-out command says which part may show a secret", async () => {
  const failing = outOfProcess()
  failing.outside.hook = ({ method }) => { if (method === "DOM.enable") throw new Error(PASSWORD) }
  const native = fakeDriver(failing)
  native.page.goto = () => new Promise(() => {})
  const adapter = adapterFor(native, await mkTempRoot("auth-timeout-unread-shot-"), 2000)
  await adapter.call(["snapshot"])
  await assert.rejects(adapter.call(["goto", "https://app.example.test/next"]),
    /^Error: AUTH_TIMEOUT: .*; evidence kept before the close: screenshot \S+ \(Keep this picture private until you have looked at it\. .*did not read: the frame at https:\/\/frame\.example\.test\/part-0\.\); main document status/u)
  await adapter.close().catch(() => {})
})

test("a screenshot of a page with a closed shadow root names it", async () => {
  const native = fakeDriver()
  const send = native.cdp.send
  native.cdp.send = async (method, params) => {
    const reply = await send(method, params)
    if (method === "DOM.getDocument") {
      reply.root.children[0].children[0].shadowRoots = [{ nodeType: 11, nodeName: "#document-fragment", backendNodeId: 900, shadowRootType: "closed", children: [] }]
    }
    return reply
  }
  const adapter = adapterFor(native, await mkTempRoot("auth-closed-shot-"))
  try {
    const shot = await adapter.call(["screenshot"])
    assert.ok(fs.existsSync(shot.screenshot))
    assert.match(shot.blurNote, /did not read: what is inside <body> \(a closed shadow root\)\.$/u)
  } finally { await adapter.close() }
})

test("an out-of-process child frame is read inside its owner, scrubbed by every value typed anywhere in the tab, and its refs act in it", async () => {
  const root = await mkTempRoot("auth-oopif-")
  const { packet, outside } = outOfProcess()
  const native = fakeDriver({ packet, outside })
  const send = native.oop.send
  native.oop.send = async (method, params) => {
    if (method === "DOM.querySelector") { native.calls.push(["oop", method, params]); return { nodeId: 9 } }
    if (method === "DOM.describeNode") { native.calls.push(["oop", method, params]); return { node: { backendNodeId: 304 } } }
    return send(method, params)
  }
  const adapter = adapterFor(native, root)
  try {
    const result = await adapter.call(["snapshot", "--save"])
    const artifact = fs.readFileSync(result.artifact, "utf8")
    for (const output of [JSON.stringify(result), artifact]) {
      assert.ok(output.includes(OOP_TEXT), "the frame's page text is read")
      assert.ok(output.includes("Sent [redacted]"), "the frame's typed value is scrubbed where the main page repeats it")
      for (const hidden of [PASSWORD, OOP_TYPED]) assert.equal(output.includes(hidden), false, hidden)
    }
    assert.equal(result.framesOmitted, undefined)
    const frame = all(result.snapshot).find((node) => node.role === "frame")
    assert.equal(frame.name, "Stream player")
    const field = all(frame).find((node) => node.role === "textbox")
    assert.ok(field.ref)
    await adapter.call(["fill", field.ref, "literal"])
    assert.equal(outside.packet.strings[outside.packet.documents[0].nodes.inputValue.value[0]], "literal", "typed into the frame's own field")
    assert.ok(native.calls.some((call) => call[0] === "oop" && call[1] === "DOM.querySelector"), "its own session confirms the path")
    assert.equal(native.calls.some((call) => call[0] === "cdp" && /^Runtime\.(?:evaluate|callFunctionOn)/u.test(call[1])), false)
    assert.equal(native.calls.some((call) => call[0] === "oop" && /^Runtime\./u.test(call[1])), false)
  } finally { await adapter.close() }
  // A frame that cannot be read now shows empty; the rest of the tab still reads, and the tab's password stays redacted.
  const failing = outOfProcess()
  failing.outside.hook = ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") throw new Error(PASSWORD) }
  const broken = fakeDriver(failing)
  const other = adapterFor(broken, root)
  try {
    const result = await other.call(["snapshot"])
    assert.equal(result.framesOmitted, 1)
    noPassword(result)
    assert.equal(JSON.stringify(result).includes(OOP_TEXT), false)
    assert.ok(broken.calls.some((call) => call[0] === "oop.detach"), "its session is let go")
  } finally { await other.close() }
})

test("tab-select brings the tab to the front, and refs from its snapshot act there; tab-close closes the tab it names", async () => {
  const root = await mkTempRoot("auth-tab-front-")
  const natives = [fakeDriver(), fakeDriver()]
  const context = natives[0].context
  let pages = natives.map((native) => native.page)
  context.pages = () => pages.slice()
  context.newCDPSession = async (page) => {
    const native = natives.find((candidate) => candidate.page === page)
    if (!native) throw new Error(PASSWORD)
    return native.cdp
  }
  for (const native of natives) {
    native.page.context = () => context
    native.page.isClosed = () => !pages.includes(native.page)
    native.page.close = async () => { pages = pages.filter((page) => page !== native.page); native.page.emit("close") }
  }
  const adapter = auth.create(context, root, 5000)
  try {
    await adapter.call(["snapshot"])
    assert.deepEqual(await adapter.call(["tab-list"]), { tabs: [{ index: 0, selected: true, url: "https://app.example.test/work" }, { index: 1, selected: false, url: "https://app.example.test/work" }] })
    const selected = await adapter.call(["tab-select", "1"])
    assert.equal(natives[1].calls.filter((call) => call[0] === "bringToFront").length, 1)
    await adapter.call(["click", inputRef(selected)])
    assert.equal(natives[1].calls.filter((call) => call[0] === "click").length, 1, "the ref acts in the selected tab")
    assert.equal(natives[0].calls.some((call) => call[0] === "click"), false)
    natives[0].page.bringToFront = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["tab-select", "0"]), (error) => /AUTH_TAB_ACTION_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
    assert.deepEqual(await adapter.call(["tab-list"]), { tabs: [{ index: 0, selected: false, url: "https://app.example.test/work" }, { index: 1, selected: true, url: "https://app.example.test/work" }] }, "a tab that cannot come forward is not selected")
    const kept = inputRef(await adapter.call(["snapshot"]))
    assert.deepEqual(await adapter.call(["tab-close", "0"]), { closed: true, page: { url: "https://app.example.test/work" } }, "the reply says which tab is now in front")
    assert.deepEqual(pages, [natives[1].page])
    assert.deepEqual(await adapter.call(["tab-list"]), { tabs: [{ index: 0, selected: true, url: "https://app.example.test/work" }] })
    await adapter.call(["click", kept])
    assert.equal(natives[1].calls.filter((call) => call[0] === "click").length, 2, "closing another tab keeps this tab's refs")
    for (const args of [["tab-close", "5"], ["tab-close", "-1"], ["tab-close", "x"]]) await assert.rejects(adapter.call(args), /AUTH_(TAB|ARGUMENTS)_REFUSED/u)
    assert.deepEqual(await adapter.call(["tab-close", "0"]), { closed: true }, "closing the last tab leaves no tab to name")
  } finally { await adapter.close() }
})

test("screenshot saves the tab or one element in the private files folder", async () => {
  const root = await mkTempRoot("auth-screenshot-")
  const native = framedDriver()
  const adapter = adapterFor(native, root)
  try {
    const page = await adapter.call(["screenshot"])
    assert.deepEqual(Object.keys(page), ["screenshot", "page"])
    assert.equal(typeof page.page.url, "string")
    assert.equal(typeof page.page.title, "string")
    assert.equal(JSON.stringify(page.page).includes(PASSWORD), false)
    assert.equal(path.dirname(page.screenshot), root)
    assert.match(path.basename(page.screenshot), /^screenshot-[0-9a-f-]{36}\.png$/u)
    assert.ok(fs.existsSync(page.screenshot))
    const shot = native.calls.find((call) => call[0] === "page.screenshot")[1]
    assert.equal(shot.fullPage, false)
    assert.equal(shot.timeout, 5000)
    await adapter.call(["screenshot", "--full"])
    assert.equal(native.calls.filter((call) => call[0] === "page.screenshot")[1][1].fullPage, true)
    const ref = inputRef(await adapter.call(["snapshot"]))
    const element = await adapter.call(["screenshot", ref])
    const call = native.calls.find((entry) => entry[0] === "element.screenshot")
    assert.equal(call[1], 104)
    assert.equal(call[2].path, element.screenshot)
    assert.match(call[2].style, /blur/u)
    assert.ok(native.calls.some((entry) => entry[0] === "dispose" && entry[1] === 104), "the element handle is let go")
    for (const args of [["screenshot", "--full", "--full"], ["screenshot", ref, "--full"], ["screenshot", "x"], ["screenshot", ref, ref], ["screenshot", "--path=/tmp/x.png"]]) {
      await assert.rejects(adapter.call(args), /AUTH_ARGUMENTS_REFUSED/u, JSON.stringify(args))
    }
    await assert.rejects(adapter.call(["screenshot", "e999"]), /AUTH_TARGET_REFUSED/u)
    const files = fs.readdirSync(root).length
    native.page.screenshot = async (options) => { fs.writeFileSync(options.path, "PARTIAL"); throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["screenshot"]), (error) => /AUTH_SCREENSHOT_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
    assert.equal(fs.readdirSync(root).length, files, "a failed screenshot leaves no partial file")
    native.page.screenshot = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["screenshot"]), /AUTH_SCREENSHOT_FAILED/u, "nothing was written to remove")
    const stale = inputRef(await adapter.call(["snapshot"]))
    native.packet.strings.push("Delete everything")
    native.packet.documents[0].nodes.attributes[3][3] = native.packet.strings.length - 1
    await assert.rejects(adapter.call(["screenshot", stale]), /AUTH_SNAPSHOT_INVALIDATED/u, "an element that changed is not pictured")
    assert.equal(fs.readdirSync(root).length, files)
  } finally { await adapter.close() }
})

test("a frame the read cannot show stays empty and is counted; two captures claiming one frame show neither, and both are scrubbed", () => {
  const { packet, outside } = outOfProcess()
  const marked = (dom) => {
    (function mark(node) { if (node.backendNodeId === 107) node.frameId = "oop"; (node.children || []).forEach(mark) })(dom.root)
    return dom
  }
  const away = { packet: outside.packet, scope: auth.inspect(inspectedDOM(outside.packet).root), frameId: "oop" }
  const read = (dom, frames) => {
    let next = 0
    return auth.prepare(packet, auth.inspect(dom.root), "main", () => ++next, frames)
  }
  const shown = read(marked(inspectedDOM(packet)), [away])
  assert.equal(shown.frames, 0)
  assert.ok(JSON.stringify(shown.tree).includes(OOP_TEXT))
  for (const [dom, frames] of [
    [marked(inspectedDOM(packet)), []],
    [inspectedDOM(packet), [away]],
    [marked(inspectedDOM(packet)), [away, { ...away, packet: structuredClone(away.packet) }]],
  ]) {
    const prepared = read(dom, frames)
    const text = JSON.stringify(prepared.tree)
    assert.equal(prepared.frames, 1)
    assert.equal(text.includes(OOP_TEXT), false)
    assert.equal(text.includes(PASSWORD), false)
    assert.equal(text.includes(OOP_TYPED), frames.length === 0, "a frame's typed value is scrubbed whenever its capture was taken")
  }
  const missing = inspectedDOM(packet)
  missing.root.children[0].children[0].children.splice(1, 1)
  assert.equal(read(missing, [away]).frames, 1, "an owner the DOM read lacks has no frame to show")
  assert.throws(() => read(marked(inspectedDOM(packet)), [{ ...away, frameId: undefined }]), /AUTH_FRAME_COVERAGE_REFUSED/u)
})

test("an out-of-process frame's session follows the frame: let go when it goes, reopened when it is back, and a session that cannot start leaves the frame empty", async () => {
  const root = await mkTempRoot("auth-oopif-life-")
  const { packet, outside } = outOfProcess()
  const native = fakeDriver({ packet, outside })
  native.oop.detach = async () => { native.calls.push(["oop.detach"]); throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  try {
    assert.ok((await adapter.call(["snapshot"])).text.includes(OOP_TEXT))
    const away = native.page.frames().at(-1)
    native.page.emit("framedetached", away)
    native.page.emit("framenavigated", native.page.mainFrame())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(native.calls.filter((call) => call[0] === "oop.detach").length, 1)
    assert.ok((await adapter.call(["snapshot"])).text.includes(OOP_TEXT))
    assert.equal(native.calls.filter((call) => call[0] === "newCDPSession" && call[1] === "oop").length, 2)
  } finally { await adapter.close() }
  for (const detach of [async () => {}, async () => { throw new Error(PASSWORD) }]) {
    const failing = outOfProcess()
    failing.outside.hook = ({ method }) => { if (method === "DOM.enable") throw new Error(PASSWORD) }
    const broken = fakeDriver(failing)
    broken.oop.detach = async () => { broken.calls.push(["oop.detach"]); return detach() }
    const other = adapterFor(broken, root)
    try {
      const result = await other.call(["snapshot"])
      assert.equal(result.framesOmitted, 1)
      noPassword(result)
      assert.ok(broken.calls.some((call) => call[0] === "oop.detach"))
      await other.call(["snapshot"])
      assert.equal(broken.calls.filter((call) => call[0] === "newCDPSession" && call[1] === "oop").length, 2, "a frame whose session could not start is tried again at the next read")
    } finally { await other.close() }
  }
})

test("a ref in a child frame is refused when its owner, the frame or the browser's confirmation cannot be had", async () => {
  for (const failure of ["owner", "frame", "confirm", "gone"]) {
    const root = await mkTempRoot("auth-frame-bind-")
    const native = framedDriver()
    const send = native.cdp.send
    let read = false
    let documents = 0
    native.cdp.send = async (method, params) => {
      if (method === "DOM.querySelector" && failure !== "gone") throw new Error(PASSWORD)
      // Each try reads the tab again, then asks for the document the ref was in, which is gone.
      if (method === "DOM.getDocument" && read && failure === "gone" && documents++ % 2) return { root: { nodeId: 1, backendNodeId: -1 } }
      return send(method, params)
    }
    const adapter = adapterFor(native, root)
    try {
      const result = await adapter.call(["snapshot"])
      const field = all(all(result.snapshot).find((node) => node.role === "frame")).find((node) => node.role === "textbox")
      read = true
      const frame = native.page.mainFrame()
      if (failure === "owner") frame.waitForSelector = async () => { throw new Error(PASSWORD) }
      if (failure === "frame") native.handles.get(107).contentFrame = async () => { throw new Error(PASSWORD) }
      await assert.rejects(adapter.call(["fill", field.ref, "literal"]), (error) =>
        new RegExp({ confirm: "AUTH_ACTION_FAILED", gone: "AUTH_SNAPSHOT_INVALIDATED" }[failure] || "AUTH_TARGET_REFUSED", "u").test(error.message) && !error.message.includes(PASSWORD))
      assert.equal(native.calls.some((call) => call[0] === "fill"), false)
      if (failure !== "owner") assert.ok(native.calls.some((call) => call[0] === "dispose" && call[1] === 107), "the owner handle is let go")
      if (failure === "confirm") assert.ok(native.calls.some((call) => call[0] === "dispose" && call[1] === 205), "the bound handle is let go")
    } finally { await adapter.close() }
  }
})

test("screenshot hides nothing but real secrets, and blurs those in every frame instead of painting over them", async () => {
  const root = await mkTempRoot("auth-screenshot-blur-")
  const native = framedDriver()
  const adapter = adapterFor(native, root)
  try {
    await adapter.call(["screenshot"])
    const shot = native.calls.find((call) => call[0] === "page.screenshot")[1]
    assert.equal(shot.mask, undefined, "no region is painted over")
    for (const secret of ["input[type=password]", "input[autocomplete~=one-time-code]", "[data-desk-blur]"]) assert.ok(shot.style.includes(secret), secret)
    assert.match(shot.style, /filter: blur\(/u)
    assert.doesNotMatch(shot.style, /textarea|contenteditable|#ff00ff/iu)
    const marks = native.calls.filter((call) => call[0] === "frame.evaluate").map((call) => call[2])
    const frames = native.page.frames().length
    assert.deepEqual(marks, [...Array(frames).fill(true), ...Array(frames).fill(false)], "token-looking values are marked in each frame for the picture, then unmarked")
  } finally { await adapter.close() }
  const failing = framedDriver()
  for (const frame of failing.page.frames()) frame.evaluate = async () => { throw new Error(PASSWORD) }
  const other = adapterFor(failing, root)
  try {
    assert.ok(fs.existsSync((await other.call(["screenshot"])).screenshot), "a frame that cannot be marked does not stop the picture")
  } finally { await other.close() }
})

test("token-looking values are marked for the picture and unmarked after, and plain values are left alone", async () => {
  const root = await mkTempRoot("auth-screenshot-mark-")
  const native = framedDriver()
  const fields = [{ value: "abcdef0123456789abcdef0123456789ab" }, { value: "hello there" }, { value: "x".repeat(40) }].map((field) => ({ ...field, attrs: new Set(), setAttribute(name) { this.attrs.add(name) }, removeAttribute(name) { this.attrs.delete(name) } }))
  const seen = []
  for (const frame of native.page.frames()) {
    const record = frame.evaluate
    frame.evaluate = async (fn, arg) => {
      await record(fn, arg)
      globalThis.document = { querySelectorAll: (selector) => ({ forEach: (each) => fields.forEach(each), selector }) }
      try { return fn(arg) } finally { delete globalThis.document }
    }
  }
  native.page.screenshot = async (options) => { seen.push(fields.map((field) => field.attrs.size)); return fs.promises.writeFile(options.path, "png") }
  const adapter = adapterFor(native, root)
  try {
    await adapter.call(["screenshot"])
    assert.deepEqual(seen, [[1, 0, 0]], "only the token-looking value is marked while the picture is taken")
    assert.deepEqual(fields.map((field) => field.attrs.size), [0, 0, 0], "and nothing stays marked")
  } finally { await adapter.close() }
})

test("the page's own marks are removed after a picture that failed", async () => {
  const root = await mkTempRoot("auth-screenshot-unmark-")
  const native = framedDriver()
  native.page.screenshot = async () => { throw new Error(PASSWORD) }
  const adapter = adapterFor(native, root)
  try {
    await assert.rejects(adapter.call(["screenshot"]), /AUTH_SCREENSHOT_FAILED/u)
    const marks = native.calls.filter((call) => call[0] === "frame.evaluate").map((call) => call[2])
    assert.equal(marks.filter((on) => on === false).length, native.page.frames().length)
  } finally { await adapter.close() }
})

test("type sends each key only while its target holds the focus: focus taken at once is taken back once, and focus taken again or while typing stops it, so the stealer gets no key", async () => {
  const root = await mkTempRoot("auth-type-focus-")
  // The live page: the target's focus handler starts a timer that moves focus to another field (an autofocus search
  // box, a chat composer) at once or a few keys in. The stealer must never get a key.
  for (const [atFocus, afterKeys, expected, held] of [[0, Infinity, null, "STEALTEST123"], [1, Infinity, null, "STEALTEST123"], [Infinity, Infinity, /AUTH_FOCUS_MOVED/u, ""], [0, 3, /AUTH_FOCUS_MOVED/u, "STE"]]) {
    const native = fakeDriver({ packet: nativeSnapshot({ value: "", type: "text" }) })
    const field = native.handles.get(104)
    const stealer = native.handles.get(103)
    const focus = field.focus
    let focused = 0
    let sent = 0
    field.focus = async () => { await focus(); if (focused++ < atFocus) native.focus.on = stealer }
    const type = native.page.keyboard.type
    native.page.keyboard.type = async (text) => { await type(text); if (++sent === afterKeys) native.focus.on = stealer }
    const adapter = adapterFor(native, root)
    try {
      const ref = inputRef(await adapter.call(["snapshot"]))
      if (expected) await assert.rejects(adapter.call(["type", ref, "STEALTEST123"]), (error) => expected.test(error.message))
      else assert.deepEqual((await adapter.call(["type", ref, "STEALTEST123"])).typed, { verified: true })
      const keys = native.calls.filter((call) => call[0] === "keys")
      assert.equal(keys.filter((call) => call[1] === 103).length, 0, "the stealer gets no key")
      assert.equal(keys.map((call) => call[2]).join(""), held, "the target gets every key sent")
    } finally { await adapter.close() }
  }
  // A document without the window's focus gets no keys, and only an exact true is a verdict.
  for (const setup of [(native) => { native.focus.window = false }, (native) => { native.handles.get(104).evaluate = async () => "true" }]) {
    const native = fakeDriver({ packet: nativeSnapshot({ value: "", type: "text" }) })
    setup(native)
    const adapter = adapterFor(native, root)
    try {
      await assert.rejects(adapter.call(["type", inputRef(await adapter.call(["snapshot"])), "x"]), /AUTH_FOCUS_MOVED/u)
      assert.equal(native.calls.some((call) => call[0] === "keyboard.type"), false)
    } finally { await adapter.close() }
  }
  // Focus inside an open shadow counts for its host and for the shadow's own field, and nowhere else.
  const doc = { hasFocus: () => true }
  const element = (tagName, rootHost) => ({ tagName, ownerDocument: doc, contains: () => false, getRootNode: () => ({ host: rootHost }) })
  const host = element("X-EDITOR")
  const inner = element("INPUT", host)
  const other = element("INPUT")
  host.shadowRoot = { activeElement: inner }
  doc.activeElement = host
  assert.equal(auth.FOCUSED(host), true)
  assert.equal(auth.FOCUSED(inner), true)
  assert.equal(auth.FOCUSED(other), false)
  doc.hasFocus = () => false
  assert.equal(auth.FOCUSED(inner), false, "a document without the window's focus gets no keys")
})

// ---- links that open a desktop app first ----

test("an aborted app launch, for any scheme, is named as the cause; the hint offers the web path and open-app, never a fresh browser", async () => {
  for (const [launch, scheme] of [["msteams:/l/chat/0/0?x=SECRET_QUERY", "msteams"], ["zoommtg://zoom.us/join?confno=SECRET_QUERY", "zoommtg"], ["mailto:someone@example.test", "mailto"]]) {
    const native = fakeDriver()
    const adapter = adapterFor(native, await mkTempRoot("auth-app-launch-"), WAIT_OUT_MS)
    try {
      native.page.emit("request", requestOn(native, "https://launch.example.test/prompt", { type: "document", main: true }))
      const attempt = requestOn(native, launch, { type: "document", errorText: "net::ERR_ABORTED" })
      native.page.emit("request", attempt)
      native.page.emit("requestfailed", attempt)
      const missing = await adapter.call(["wait", "never shows"])
      assert.equal(missing.diagnosis.externalScheme, scheme)
      assert.deepEqual(missing.diagnosis.network.failed, [{ host: scheme, type: "document", code: "aborted" }])
      assert.match(missing.hint, new RegExp(`Probably the page tried to open an app through its ${scheme}: link; desk-web held it back`, "u"))
      assert.match(missing.hint, /"Join from browser".*open the app on the person's screen, in their account, with \["open-app"\]/u)
      assert.doesNotMatch(missing.hint, /fresh|desktop app|network requests/u)
      assert.equal(JSON.stringify([missing.diagnosis, missing.hint]).includes("SECRET_QUERY"), false)
    } finally { await adapter.close() }
  }
})

test("an aborted browser-internal address, or an app launch the page has since left, is not named as an app launch", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-app-launch-left-"), WAIT_OUT_MS)
  try {
    const internal = requestOn(native, "data:text/html,x", { type: "document", errorText: "net::ERR_ABORTED" })
    native.page.emit("request", internal)
    native.page.emit("requestfailed", internal)
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.externalScheme, undefined)

    const launch = requestOn(native, "msteams:/l/chat/0/0", { type: "document", errorText: "net::ERR_ABORTED" })
    native.page.emit("request", launch)
    native.page.emit("requestfailed", launch)
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.externalScheme, "msteams")
    native.page.emit("request", requestOn(native, "zoommtg://zoom.us/join", { type: "document", main: true }))
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.externalScheme, "msteams", "a main navigation to an app link does not clear it")
    native.page.emit("request", requestOn(native, "https://app.example.test/work", { type: "document", main: true }))
    assert.equal((await adapter.call(["wait", "never shows"])).diagnosis.externalScheme, undefined, "a later page load clears it")
  } finally { await adapter.close() }
})

// A visible paragraph added under the page's body, as the page itself would.
function addParagraph(packet, text, backend) {
  const table = packet.documents[0].nodes
  const layout = packet.documents[0].layout
  const s = (value) => { packet.strings.push(value); return packet.strings.length - 1 }
  const add = (parent, type, name, value, id) => {
    const at = table.parentIndex.length
    table.parentIndex.push(parent); table.nodeType.push(type); table.nodeName.push(s(name))
    table.nodeValue.push(value === null ? -1 : s(value)); table.backendNodeId.push(id); table.attributes.push([])
    layout.nodeIndex.push(at); layout.styles.push(layout.styles[0].slice()); layout.bounds.push([0, 0, 10, 10]); layout.text.push(-1)
    return at
  }
  add(add(2, 1, "P", null, backend), 3, "#text", text, backend + 1)
}

test("every read says where the tab is: its address without query or fragment, and its title with typed values redacted", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-page-"))
  try {
    const at = native.packet.documents[0]
    native.packet.strings[at.documentURL] = "https://synthetic.invalid/work/item?token=PAGE_QUERY_AX#PAGE_FRAGMENT_AX"
    for (const args of [["goto", "https://synthetic.invalid/work/item"], ["snapshot"], ["find", "password"], ["wait", "password"], ["wait", "0.2"]]) {
      const result = await adapter.call(args)
      assert.deepEqual(result.page, { url: "https://synthetic.invalid/work/item", title: "Sign in" }, String(args))
    }
    native.packet.strings[at.title] = "Welcome " + PASSWORD
    const titled = await adapter.call(["snapshot"])
    assert.equal(titled.page.title, "Welcome [redacted]")
    noPassword(titled.page)
    const ref = titled.snapshot.children[0].children[0].children[0].ref
    assert.equal((await adapter.call(["click", ref])).page.url, "https://synthetic.invalid/work/item")
    at.title = -1
    assert.equal((await adapter.call(["snapshot"])).page.title, "", "a page with no title reads as an empty one")
  } finally { await adapter.close() }
})

test("a click says whether the page navigated, changed in place or stayed as it was, so a repeated click is told it did nothing", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-change-"))
  try {
    const refOf = (result) => result.snapshot.children[0].children[0].children[0].ref
    const first = await adapter.call(["snapshot"])
    const same = await adapter.call(["click", refOf(first)])
    assert.equal(same.change, "none")
    assert.match(same.changeNote, /The click left the page as your last read showed it: no navigation and no visible change\. Doing it again will not help; act on another ref/u)
    const twice = await adapter.call(["click", refOf(same)])
    assert.equal(twice.change, "none", "the same page back a second time is still said to be unchanged")
    addParagraph(native.packet, "Opened panel", 301)
    const changed = await adapter.call(["click", refOf(twice)])
    assert.equal(changed.change, "changed")
    assert.match(changed.changeNote, /The click changed the page without navigating: 2 lines added and 0 lines removed since your last read\./u)
    assert.equal((await adapter.call(["hover", refOf(changed)])).change, "none", "the change is measured against the read before each action")
    native.packet.strings[native.packet.strings.indexOf("Opened panel")] = "Closed panel"
    const swapped = await adapter.call(["press", "Enter"])
    assert.equal(swapped.change, "changed")
    assert.match(swapped.changeNote, /1 line added and 1 line removed since your last read\./u)
    native.packet.strings[native.packet.documents[0].documentURL] = "https://synthetic.invalid/next"
    const moved = await adapter.call(["click", refOf(swapped)])
    assert.equal(moved.change, "navigated")
    assert.match(moved.changeNote, /^The click navigated: the page is now https:\/\/synthetic\.invalid\/next \(Sign in\)\.$/u)
    native.packet.strings[native.packet.documents[0].documentURL] = "https://synthetic.invalid/untitled"
    native.packet.strings[native.packet.documents[0].title] = ""
    const bare = await adapter.call(["click", refOf(moved)])
    assert.match(bare.changeNote, /^The click navigated: the page is now https:\/\/synthetic\.invalid\/untitled\.$/u)
    assert.equal((await adapter.call(["snapshot"])).change, undefined, "only an action reports a change")
  } finally { await adapter.close() }
})

test("every action says what it did, goto and the typing and viewport commands included", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-change-all-"))
  try {
    const at = native.packet.documents[0]
    native.packet.strings[at.documentURL] = "https://synthetic.invalid/first"
    const moved = await adapter.call(["goto", "https://synthetic.invalid/first"])
    assert.equal(moved.change, "navigated", "a goto with no earlier read still navigated")
    assert.match(moved.changeNote, /^The goto navigated: the page is now https:\/\/synthetic\.invalid\/first \(Sign in\)\.$/u)
    const again = await adapter.call(["goto", "https://synthetic.invalid/first"])
    assert.equal(again.change, "none", "the same document back is said to be unchanged")
    assert.match(again.changeNote, /^The goto left the page as your last read showed it: the same document and no visible change\./u)
    native.packet.strings[at.documentURL] = "https://synthetic.invalid/next"
    const next = await adapter.call(["reload"])
    assert.equal(next.change, "navigated")
    assert.equal((await adapter.call(["go-back"])).change, "none")
    const ref = next.snapshot.children[0].children[0].children[0].ref
    const typed = await adapter.call(["fill", ref, "hello"])
    assert.equal(typed.change, "none")
    assert.match(typed.changeNote, /typed values are never shown; typed\.verified says whether the field holds the text\./u)
    assert.equal(typeof typed.typed.verified, "boolean")
    const waited = await adapter.call(["wait", "0.2"])
    assert.equal(waited.change, "none")
    assert.equal(waited.changeNote, "The wait left the page as your last read showed it: nothing it shows changed while waiting.")
    addParagraph(native.packet, "Loaded later", 302)
    const found = await adapter.call(["wait", "Loaded later"])
    assert.equal(found.change, "changed", "a wait is measured against the read before it, not its own polls")
    assert.equal(found.waited.found, true)
    for (const args of [["resize", "800", "600"], ["mousewheel", "0", "100"]]) {
      const result = await adapter.call(args)
      assert.equal(result.change, "none", String(args))
      assert.match(result.changeNote, new RegExp(`^The ${args[0]} left the page as your last read showed it`, "u"))
      assert.equal(result.page.url, "https://synthetic.invalid/next")
    }
  } finally { await adapter.close() }
})

test("a screenshot is saved in the evidence folder, outside the context's files, and says it survives close", async () => {
  const root = await mkTempRoot("auth-evidence-files-")
  const evidence = path.join(await mkTempRoot("auth-evidence-"), "session")
  const native = framedDriver()
  const adapter = auth.create(native.context, root, 5000, { ...ONCE, evidenceDir: evidence })
  try {
    const shot = await adapter.call(["screenshot"])
    assert.equal(path.dirname(shot.screenshot), evidence)
    assert.equal(shot.survivesClose, true)
    assert.match(shot.note, /saved in this session's evidence folder, outside the browser context's files, so it is still there after browser_context close\./u)
    assert.deepEqual(fs.readdirSync(root), [], "nothing is left in the context's files folder")
    assert.match(native.calls.find((call) => call[0] === "page.screenshot")[1].style, /blur/u, "secrets are still blurred")
    if (!NO_POSIX_MODES) assert.equal(fs.statSync(evidence).mode & 0o777, 0o700)
    await adapter.close()
    removeTreeSync(root)
    assert.ok(fs.existsSync(shot.screenshot), "the picture is there after the context's folder is gone")
  } finally { await adapter.close().catch(() => {}) }
})

test("a wait for text that has not shown stops early, saying why, once nothing has moved on the page for a while", async () => {
  const native = fakeDriver()
  const adapter = auth.create(native.context, await mkTempRoot("auth-stuck-"), 40000, { snapshotAttempts: 1, stuckMs: 1500 })
  try {
    await adapter.call(["snapshot"])
    const started = Date.now()
    const stuck = await adapter.call(["wait", "never shows"])
    assert.ok(Date.now() - started < 8000, "it did not sit for the wait's full limit")
    assert.equal(stuck.waited.found, false)
    assert.ok(stuck.waited.stuck.seconds >= 1.5)
    assert.match(stuck.hint, /^The text did not show, and the page has been still for [\d.]+ s \(no request and no change on it\), so waiting longer will not help\. Probably the page finished loading without that text/u)
    assert.match(stuck.hint, /\["find","<part of the text>"\]/u)
    assert.equal(stuck.page.title, "Sign in")
    assert.equal(stuck.change, "none", "a stuck wait says the page did not change while it waited")
    assert.deepEqual(stuck.diagnosis.network.pending, [])
    assert.equal(stuck.diagnosis.screenshotSkipped, false)
    const gone = await adapter.call(["wait", "--gone", "Password"])
    assert.match(gone.hint, /^The text did not go, and the page has been still for /u)
  } finally { await adapter.close() }
})

test("a wait does not stop early while a request is pending or the page keeps changing", async () => {
  const busy = fakeDriver()
  const pending = auth.create(busy.context, await mkTempRoot("auth-moving-"), 6000, { snapshotAttempts: 1, stuckMs: 1000 })
  try {
    busy.page.emit("request", requestOn(busy, "https://api.example.test/slow", { type: "fetch" }))
    const waited = await pending.call(["wait", "never shows"])
    assert.equal(waited.waited.stuck, undefined, "a request still pending is network activity")
    assert.match(waited.hint, /^The text did not show within 3 s\./u)
  } finally { await pending.close() }
  let tick = 0
  const live = fakeDriver({ hook: ({ method }) => { if (method === "DOMSnapshot.captureSnapshot") addParagraph(live.packet, "Tick " + tick++, 400 + tick * 2) } })
  const moving = auth.create(live.context, await mkTempRoot("auth-changing-"), 6000, { snapshotAttempts: 1, stuckMs: 1500 })
  try {
    const waited = await moving.call(["wait", "never shows"])
    assert.equal(waited.waited.stuck, undefined, "a page whose lines keep changing is not stuck")
  } finally { await moving.close() }
})

test("no hint for a signed-in profile suggests a fresh browser, another profile or a desktop app", async () => {
  const away = /fresh|desktop app|another route|another profile/iu
  const causes = {
    main: (native) => { const main = requestOn(native, "https://app.example.test/work", { type: "document", main: true, errorText: "net::ERR_NAME_NOT_RESOLVED" }); native.page.emit("request", main); native.page.emit("requestfailed", main) },
    status: (native) => { const main = requestOn(native, "https://app.example.test/work", { type: "document", main: true }); native.page.emit("request", main); native.page.emit("response", { request: () => main, status: () => 503 }); native.page.emit("requestfinished", main) },
    hosts: (native) => native.page.emit("request", requestOn(native, "https://cdn.example.test/app.js", { type: "script" })),
    scripts: (native) => native.page.emit("pageerror", new Error("boom")),
    loading: () => {},
  }
  for (const [cause, make] of Object.entries(causes)) {
    const native = fakeDriver()
    const adapter = auth.create(native.context, await mkTempRoot("auth-profile-hints-"), 6000, { snapshotAttempts: 1, evidenceMs: 500, stuckMs: 1000 })
    try {
      make(native)
      const missing = await adapter.call(["wait", "never shows"])
      assert.ok(missing.hint, cause)
      assert.equal(away.test(missing.hint), false, `${cause}: ${missing.hint}`)
    } finally { await adapter.close() }
  }
})

// A page that points itself at an app address, refused as the browser refuses it.
function tryLaunch(native, address = "zoomus://zoom.us/join?confno=SECRET_QUERY") {
  const attempt = requestOn(native, address, { type: "document", main: true, errorText: "net::ERR_ABORTED" })
  native.page.emit("request", attempt)
  native.page.emit("requestfailed", attempt)
}

const movesOn = (native) => native.page.emit("request", requestOn(native, "https://app.example.test/web", { type: "document", main: true }))
const clicks = (native) => native.calls.filter((call) => call[0] === "click").length

test("a navigation whose page tries to open an app follows the page's web option once, even when the launch holds the load back", async () => {
  const native = fakeDriver({ packet: buttonSnapshot("Join from browser") })
  native.page.goto = async () => { native.calls.push(["goto"]); tryLaunch(native) }
  native.page.waitForLoadState = () => new Promise(() => {})
  const adapter = adapterFor(native, await mkTempRoot("auth-launch-follow-"), 8000)
  try {
    const reply = await adapter.call(["goto", "https://zoom.example.test/j/1"])
    assert.deepEqual([reply.appLaunch.how, reply.appLaunch.refused, reply.appLaunch.by, reply.appLaunch.followed], ["followed", ["zoomus"], "app.example.test", { role: "button", name: "Join from browser" }])
    assert.equal(clicks(native), 1)
    assert.equal(reply.change, "navigated")
    assert.equal(JSON.stringify(reply.appLaunch).includes("SECRET_QUERY"), false)
    assert.equal((await adapter.call(["snapshot"])).appLaunch, undefined, "a launch is reported once")
  } finally { await adapter.close() }
})

test("a launch the page makes just after its load is found when the page shows a web option, and not waited for when it does not", async () => {
  const late = fakeDriver({ packet: buttonSnapshot("Continue in browser") })
  late.page.goto = async () => { setTimeout(() => tryLaunch(late, "slack://open"), 150) }
  const adapter = adapterFor(late, await mkTempRoot("auth-launch-late-"), 8000)
  try {
    const reply = await adapter.call(["goto", "https://slack.example.test/x"])
    assert.deepEqual([reply.appLaunch.how, reply.appLaunch.refused, clicks(late)], ["followed", ["slack"], 1])
  } finally { await adapter.close() }

  const quiet = fakeDriver({ packet: buttonSnapshot("Continue in browser") })
  const still = adapterFor(quiet, await mkTempRoot("auth-launch-none-"), 8000)
  try {
    const reply = await still.call(["goto", "https://app.example.test/x"])
    assert.deepEqual([reply.appLaunch, clicks(quiet)], [undefined, 0], "a page that opens no app is left alone, whatever it offers")
  } finally { await still.close() }
})

test("a page that moves on by itself after the launch is not clicked; one that shows its web option late is followed; one with none says what to do", async () => {
  const own = fakeDriver()
  own.page.goto = async () => { tryLaunch(own); movesOn(own) }
  own.page.waitForLoadState = async () => { throw new Error("timeout") }
  const first = adapterFor(own, await mkTempRoot("auth-launch-page-"), 8000)
  try {
    const reply = await first.call(["goto", "https://app.example.test/start"])
    assert.deepEqual([reply.appLaunch.how, clicks(own)], ["page", 0])
    assert.match(reply.appLaunch.note, /took its own web path, and it is now https:\/\/synthetic\.invalid\/\./u)
  } finally { await first.close() }

  const slow = fakeDriver({ packet: buttonSnapshot("Please wait") })
  slow.page.goto = async () => {
    tryLaunch(slow)
    setTimeout(() => {
      const [table, layout] = [slow.packet.documents[0].nodes, slow.packet.documents[0].layout]
      slow.packet.strings[table.nodeValue[4]] = slow.packet.strings[layout.text[3]] = "Join from browser"
    }, 300)
  }
  const second = adapterFor(slow, await mkTempRoot("auth-launch-slow-"), 8000)
  try {
    const reply = await second.call(["goto", "https://zoom.example.test/j/1"])
    assert.deepEqual([reply.appLaunch.how, clicks(slow)], ["followed", 1])
  } finally { await second.close() }

  const none = fakeDriver()
  none.page.goto = async () => { tryLaunch(none, "figma://file/x") }
  const third = adapterFor(none, await mkTempRoot("auth-launch-nothing-"), 1600)
  try {
    const reply = await third.call(["goto", "https://figma.example.test/file/x"])
    assert.deepEqual([reply.appLaunch.how, reply.appLaunch.refused, reply.appLaunch.webOption], ["none", ["figma"], undefined])
    assert.deepEqual(reply.appLaunch.next, [["wait", "<text you expect>"], ["snapshot", "--interactive"], ["open-app"]])
  } finally { await third.close() }
})

test("a web option whose click does not complete is named with the click to try, and a read reports a launch without acting", async () => {
  const stuck = fakeDriver({ packet: buttonSnapshot("Use the web app instead") })
  stuck.handles.get(104).click = async () => { throw new Error("timeout waiting for enabled " + PASSWORD) }
  stuck.page.goto = async () => { tryLaunch(stuck, "msteams:/l/chat/0/0") }
  const adapter = adapterFor(stuck, await mkTempRoot("auth-launch-click-"), 8000)
  try {
    const reply = await adapter.call(["goto", "https://teams.example.test/l/chat/0/0"])
    assert.equal(reply.appLaunch.how, "none")
    assert.match(reply.appLaunch.note, /following it did not work: its click did not complete\. To stay in the browser, click it with \["click","e\d+"\]/u)
    assert.deepEqual(reply.appLaunch.next, [["click", reply.appLaunch.webOption.ref], ["open-app"]])
  } finally { await adapter.close() }

  const reads = fakeDriver({ packet: buttonSnapshot("Continue on this browser") })
  const reader = adapterFor(reads, await mkTempRoot("auth-launch-read-"), 8000)
  try {
    await reader.call(["snapshot"])
    tryLaunch(reads, "spotify:track:1")
    const found = await reader.call(["find", "browser"])
    assert.deepEqual([found.appLaunch.how, found.appLaunch.refused, found.appLaunch.webOption.name, clicks(reads)], ["none", ["spotify"], "Continue on this browser", 0])
    for (let launches = 0; launches < 205; launches++) tryLaunch(reads)
    movesOn(reads)
    const moved = await reader.call(["snapshot", "--interactive"])
    assert.deepEqual([moved.appLaunch.how, moved.appLaunch.webOption], ["page", undefined])
  } finally { await reader.close() }
})

const launchOption = require("../../../../../plugins/desk/mcp/web-launch.cjs")

test("a web option is found by what it says, whichever site it is on, and downloads and app buttons are not one", () => {
  const tree = (...controls) => ({ role: "document", children: controls.map(([role, name, ref], index) => ({ role, ref: ref ?? `e${index + 1}`, visible: true, children: [{ role: "text", text: name }] })) })
  for (const name of ["Join from browser", "Join meeting from this browser", "Continue on this browser", "Use the web app instead", "Continue in browser",
    "Open this link in your browser", "Launch web player", "Use Notion in your browser", "Open in the web app"]) {
    assert.equal(launchOption.webOptionIn(tree(["button", name]))?.name, name, name)
  }
  for (const name of ["Join from Zoom Workplace app", "Open Teams app to join a meeting", "Download Teams application", "Download a supported browser", "Switch browsers",
    "Your browser is not supported", "Open in the desktop app", "Why do I need a browser extension?", "x".repeat(200) + " in browser"]) {
    assert.equal(launchOption.webOptionIn(tree(["button", name])), null, name)
  }
  assert.deepEqual(launchOption.webOptionIn({ role: "document", children: [{ role: "generic", ref: "e1", visible: true, children: [{ role: "text", text: "[redacted]" }, { role: "text", text: "Open in the web app" }] }] }),
    { ref: "e1", role: "control", name: "Open in the web app" }, "a styled element that reads like a web option is found when it is shown")
  assert.equal(launchOption.webOptionIn({ role: "document", children: [{ role: "textbox", ref: "e1", name: "Join from browser", children: [] }] }), null, "only a link, button or styled element is one")
  assert.deepEqual(launchOption.webOptionIn({ role: "document", children: [{ role: "link", ref: "e4", name: "Open in browser", children: [] }, { role: "link", ref: "e5", name: "Join in browser", children: [] }] }),
    { ref: "e4", role: "link", name: "Open in browser" }, "among the same length, the first on the page")
  assert.deepEqual(launchOption.webOptionIn({ role: "document", children: [{ role: "button", ref: "e1", children: [{ role: "generic", children: [{ role: "text", text: "Join   from" }, { role: "text", text: "browser" }] }] }] }),
    { ref: "e1", role: "button", name: "Join from browser" }, "a name split across its text is joined")
  assert.deepEqual(launchOption.webOptionIn(tree(["button", "Open the app", "e1"], ["link", "Continue in browser", "e2"])), { ref: "e2", role: "link", name: "Continue in browser" })
  assert.equal(launchOption.webOptionIn({ role: "document", children: [{ role: "button", ref: "e1", visible: false, name: "Continue in browser", children: [] }] }), null, "a hidden control is not offered")
  assert.deepEqual(launchOption.webOptionInText('- heading "Join"\n  - button "Open app" [ref=e3]\n  - link "Join from browser" [ref=e4] [cursor=pointer]:'), { ref: "e4", role: "link", name: "Join from browser" })
  assert.equal(launchOption.webOptionInText("- generic [ref=e1]"), null)
})

test("every app-launch report says which app was refused and what happened, and names open-app while there is a link to open", () => {
  const option = { ref: "e5", role: "button", name: "Join from browser" }
  const reports = [
    launchOption.report({ schemes: ["zoomus"], host: "zoom.us", how: "followed", option, url: "https://zoom.us/wc", opens: { scheme: "zoomus", host: "zoom.us", address: "zoomus://zoom.us/join?confno=SECRET_QUERY" } }),
    launchOption.report({ schemes: ["msteams", "web+msteams"], host: "teams.microsoft.com", how: "page", url: "https://teams.microsoft.com/v2/" }),
    launchOption.report({ schemes: ["slack"], host: "app.slack.com", how: "none", option, problem: "its click did not complete" }),
    launchOption.report({ schemes: ["figma"], host: "unknown", how: "none" })
  ]
  assert.deepEqual(reports.map((report) => report.how), ["followed", "page", "none", "none"])
  assert.deepEqual(reports[2].next, [["click", "e5"]])
  assert.match(reports[0].note, /held back an attempt by zoom\.us to open an app \(zoomus:\).*followed the page's own web option, the button "Join from browser"/u)
  assert.match(reports[1].note, /\(msteams:, web\+msteams:\)/u)
  assert.match(reports[3].note, /held back an attempt by a page with no site of its own to open an app/u)
  for (const report of reports) {
    assert.equal(vagueFailuresIn(report.note).length, 0, report.note)
  }
  assert.match(reports[0].note, /To open the app instead, run \["open-app"\]: the zoomus: link from zoom\.us then opens on the person's screen, in their account\.$/u)
  assert.deepEqual(reports[0].next, [["open-app"]])
  assert.equal(JSON.stringify(reports).includes("SECRET_QUERY"), false)
  for (const gone of reports.slice(1)) assert.doesNotMatch(JSON.stringify(gone), /open-app/u, "a link that is gone is not offered")
})

// ---- open-app ----

// The system's opener, faked: nothing on this computer is ever launched. `ends` is how the opener ends.
function fakeOpener({ platform = "darwin", env = {}, waitMs = 5000, ends = (child) => child.emit("exit", 0) } = {}) {
  const runs = []
  const spawn = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { unref() {} })
    runs.push({ file, args, options })
    setImmediate(() => ends(child))
    return child
  }
  return { runs, opener: { platform, env, spawn, waitMs } }
}

const openerAdapter = (native, root, opener) => auth.create(native.context, root, 8000, { ...ONCE, opener })

test("open-app opens the link the last reply reported, once an agent asks, and no reply shows the link", async () => {
  const native = fakeDriver({ packet: buttonSnapshot("Join from browser") })
  const { runs, opener } = fakeOpener()
  const adapter = openerAdapter(native, await mkTempRoot("auth-open-app-"), opener)
  try {
    await adapter.call(["snapshot"])
    tryLaunch(native)
    const untold = await adapter.call(["open-app"])
    assert.equal(untold.openApp.handedOver, false)
    assert.match(untold.openApp.note, /^Nothing was opened: .*If this reply reports one, run \["open-app"\] again/u)
    assert.match(untold.appLaunch.note, /held back an attempt by app\.example\.test to open an app \(zoomus:\).*run \["open-app"\]: the zoomus: link from app\.example\.test/u, "the app and its site are named before anything opens")
    assert.ok(untold.text, "the page's state comes with it")
    assert.deepEqual(runs, [], "a page's launch opens nothing by itself")

    native.page.emit("console", { type: () => "error", text: () => "Failed to launch 'zoomus://zoom.us/join?confno=SECRET_QUERY' because the scheme does not have a registered handler." })
    const said = await adapter.call(["console"])
    assert.equal(said.result[0].text, "Failed to launch 'zoomus:[held back]' because the scheme does not have a registered handler.")

    // Another app the page tries now is not the one the agent was told about.
    tryLaunch(native, "ms-other:SECRET_QUERY")
    const opened = await adapter.call(["open-app"])
    assert.deepEqual(opened, { openApp: { scheme: "zoomus", by: "app.example.test", handedOver: true,
      note: "desk-web handed the zoomus: link from app.example.test to macOS to open. It cannot see whether the app opened; if it did, it is on the person's screen, in their account. The page in this browser has not changed." },
    page: { url: "https://app.example.test/work" } })
    assert.deepEqual(runs.map((run) => [run.file, run.args, run.options.shell]), [["/usr/bin/open", ["zoomus://zoom.us/join?confno=SECRET_QUERY"], false]])
    const next = await adapter.call(["snapshot"])
    assert.deepEqual(next.appLaunch.refused, ["ms-other"])
    assert.equal(JSON.stringify([untold, opened, next]).includes("SECRET_QUERY"), false)
  } finally { await adapter.close() }
})

test("a launch a new tab tried before it was announced is told once that tab is in front", async () => {
  const native = fakeDriver()
  const { runs, opener } = fakeOpener()
  const adapter = openerAdapter(native, await mkTempRoot("auth-open-app-popup-"), opener)
  try {
    await adapter.call(["snapshot"])
    const attempt = requestOn(native, "zoomus://zoom.us/join?confno=SECRET_QUERY", { type: "document", main: true, errorText: "net::ERR_ABORTED" })
    const frame = attempt.frame()
    let announced = false
    attempt.frame = () => { if (!announced) throw new Error("not announced"); return frame }
    frame.page = () => native.page
    native.context.emit("request", attempt)
    native.context.emit("requestfailed", attempt)
    announced = true
    native.context.emit("page", native.page)
    assert.match((await adapter.call(["snapshot"])).appLaunch.note, /to open an app \(zoomus:\)/u)
    assert.equal(runs.length, 0)
  } finally { await adapter.close() }
})

test("a held link goes when its tab loads another page or the agent navigates, and stays through the page's own web path", async () => {
  const native = fakeDriver()
  const { runs, opener } = fakeOpener()
  const adapter = openerAdapter(native, await mkTempRoot("auth-open-app-gone-"), opener)
  const handedOver = async () => (await adapter.call(["open-app"])).openApp.handedOver
  try {
    native.page.goto = async () => { tryLaunch(native); movesOn(native) }
    const page = await adapter.call(["goto", "https://app.example.test/start"])
    assert.equal(page.appLaunch.how, "page")
    assert.match(page.appLaunch.note, /run \["open-app"\]/u)
    assert.equal(await handedOver(), true, "the web path the page took in the same command keeps it")
    movesOn(native)
    assert.equal(await handedOver(), false, "a later page load drops it")

    tryLaunch(native)
    assert.ok((await adapter.call(["snapshot"])).appLaunch)
    native.page.goto = async () => {}
    await adapter.call(["goto", "https://app.example.test/other"])
    assert.equal(await handedOver(), false, "the agent's navigation drops it")

    // Never reported, and the agent's click then left the page: it is told, but there is nothing left to open.
    await adapter.call(["snapshot"])
    tryLaunch(native)
    native.page.keyboard.press = async () => { movesOn(native) }
    const left = await adapter.call(["press", "Enter"])
    assert.doesNotMatch(left.appLaunch.note, /open-app/u)
    assert.equal(await handedOver(), false)
    assert.equal(runs.length, 1)
  } finally { await adapter.close() }
})

test("the site named is the one that asked: another site's frame, or none for a tab with no page", () => {
  const top = {}
  const page = { url: () => "https://app.example.test/work", mainFrame: () => top }
  const from = (frame) => launchOption.siteUrl(page, { frame })?.hostname
  assert.equal(from(() => top), "app.example.test")
  assert.equal(from(() => ({ url: () => "https://ads.example.test/x" })), "ads.example.test")
  assert.equal(from(() => ({ url: () => "about:blank" })), "app.example.test")
  assert.equal(from(() => { throw new Error("gone") }), "app.example.test")
  page.url = () => ""
  assert.equal(from(() => top), undefined)
})

test("each system's own opener gets the link as one argument with no shell, and what it reports is told", async () => {
  const held = { scheme: "msteams", host: "teams.example.test", address: "msteams:/l/meet\"up join?x=SECRET_QUERY" }
  const open = async (given) => {
    const { runs, opener } = fakeOpener(given)
    const reply = await launchOption.openHeld(opener, held)
    assert.equal(JSON.stringify(reply).includes("SECRET_QUERY"), false)
    assert.deepEqual(vagueFailuresIn(reply.note), [])
    return { run: runs[0], reply }
  }
  const link = "msteams:/l/meet%22up%20join?x=SECRET_QUERY"
  const windows = await open({ platform: "win32", env: { SystemRoot: "D:\\Win" } })
  assert.deepEqual([windows.run.file, windows.run.args], ["D:\\Win\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", link]])
  assert.match(windows.reply.note, /to Windows to open\. It cannot see whether the app opened/u)
  assert.equal((await open({ platform: "win32" })).run.file, "C:\\Windows\\System32\\rundll32.exe")
  const lasting = await open({ platform: "linux", waitMs: 20, ends: () => {} })
  assert.deepEqual([lasting.run.file, lasting.run.args, lasting.reply.handedOver], ["xdg-open", [link], true], "an opener that stays with its app is left running")

  const refused = await open({ ends: (child) => child.emit("exit", 1) })
  assert.equal(refused.reply.handedOver, false)
  assert.match(refused.reply.note, /^The app did not open: macOS reported a failure \(exit code 1\) for the msteams: link from teams\.example\.test\. Most often no app on this computer opens msteams: links\. To stay in the browser/u)
  const missing = await open({ platform: "linux", ends: (child) => child.emit("error", Object.assign(new Error(link), { code: "ENOENT" })) })
  assert.match(missing.reply.note, /Linux reported a failure \(ENOENT\)/u)
  const none = await open({ platform: "sunos" })
  assert.equal(none.run, undefined)
  assert.match(none.reply.note, /^Nothing was opened: desk-web knows no safe way to open the msteams: link from teams\.example\.test on sunos\./u)
})

test("in a fresh browser the tab keeps its own held link, marks each try, and drops it when it loads another page", async () => {
  const folder = await mkTempRoot("launch-mark-")
  const before = process.env.PWTEST_DAEMON_SESSION_DIR
  const main = {}
  const said = (line) => ({ text: () => line })
  const failed = "Failed to launch 'zoomus://zoom.us/join?confno=SECRET_QUERY' because the scheme does not have a registered handler."
  class Page extends EventEmitter { async consoleMessages() { return [said(failed), said("page's own 'words'")] } }
  const tabs = []
  const sessions = new Map()
  const context = Object.assign(new EventEmitter(), {
    pages: () => tabs,
    newCDPSession: async (of) => {
      if (of !== page) throw new Error("the tab has closed")
      sessions.set(of, Object.assign(new EventEmitter(), { send: async () => ({}) }))
      return sessions.get(of)
    },
  })
  const tab = (url, opener = null) => {
    const own = Object.assign(new Page(), { url: () => url, context: () => context, opener: async () => opener })
    const frame = tabs.length ? { page: () => own } : Object.assign(main, { page: () => own })
    tabs.push(own)
    return Object.assign(own, { mainFrame: () => frame })
  }
  const page = tab("https://zoom.example.test/j/1")
  const request = (url, frame = main) => ({ url: () => url, isNavigationRequest: () => true, frame: () => frame })
  const ask = (code, of = page) => (0, eval)(`(${code})`)(of)
  const marks = () => fs.statSync(path.join(folder, launchOption.MARK)).size
  try {
    process.env.PWTEST_DAEMON_SESSION_DIR = folder
    assert.deepEqual([ask(launchOption.TELL), ask(launchOption.TOLD)], [null, null], "a tab that is not watched holds nothing")
    await launchOption.default({ page })
    await launchOption.default({ page })
    const quiet = "Failed to launch 'zoomus:[held back]' because the scheme does not have a registered handler."
    const lines = []
    page.on("console", (message) => lines.push(message.text()))
    page.emit("console", said(failed))
    assert.deepEqual(lines, [quiet], "the driver's console log does not get the link")
    assert.deepEqual((await page.consoleMessages()).map((message) => message.text()), [quiet, "page's own 'words'"])
    const link = "zoomus://zoom.us/join?confno=SECRET_QUERY"
    const attempt = () => { page.emit("request", request(link)); page.emit("requestfailed", request(link)) }
    page.emit("requestfailed", request("https://cdn.example.test/app.js"))
    attempt()
    assert.equal(marks(), 1)
    assert.equal(fs.readFileSync(path.join(folder, launchOption.MARK), "utf8"), ".", "the mark says nothing about the link")
    assert.equal(ask(launchOption.TOLD), null, "an unreported link cannot be opened")
    assert.deepEqual(ask(launchOption.TELL), { scheme: "zoomus", host: "zoom.example.test", elsewhere: false })
    assert.equal(ask(launchOption.TELL), null, "it is told once")
    assert.equal(ask(launchOption.TOLD).address, link)
    page.emit("request", request("https://zoom.example.test/part", {}))
    assert.equal(ask(launchOption.TOLD).address, link, "a frame's load is not the tab's")
    attempt()
    page.emit("request", request("https://zoom.example.test/wc"))
    assert.deepEqual([ask(launchOption.TELL), ask(launchOption.TOLD)], [null, null])

    // A tab opened on the link itself is never announced: the tab that asked for it holds the launch.
    sessions.get(page).emit("Page.windowOpen", { url: "https://zoom.example.test/help" })
    assert.equal(ask(launchOption.TELL), null)
    sessions.get(page).emit("Page.windowOpen", { url: link })
    assert.deepEqual(ask(launchOption.TELL), { scheme: "zoomus", host: "zoom.example.test", elsewhere: false })
    assert.equal(ask(launchOption.TOLD).address, link)

    // A new tab's first navigations reach only the context, until the driver announces the tab.
    const opens = (url, tries) => {
      const popup = tab(url, page)
      const frame = popup.mainFrame()
      let announced = false
      for (const [name, address] of tries) context.emit(name, { url: () => address, isNavigationRequest: () => true, frame: () => { if (!announced) throw new Error("not announced"); return frame } })
      context.emit("request", { isNavigationRequest: () => false, frame: () => { throw new Error("not announced") } })
      announced = true
      context.emit("page", popup)
      return popup
    }
    const marked = marks()
    const popup = opens("https://zoom.example.test/launch", [["request", "https://zoom.example.test/launch"], ["request", link], ["requestfailed", link]])
    assert.equal(marks(), marked + 1, "a launch from before the tab was announced is marked")
    await launchOption.default({ page: popup })
    assert.deepEqual(ask(launchOption.TELL), { scheme: "zoomus", host: "zoom.example.test", elsewhere: true }, "the tab in front says another tab holds one")
    assert.deepEqual(ask(launchOption.TELL, popup), { scheme: "zoomus", host: "zoom.example.test", elsewhere: false })
    assert.equal(ask(launchOption.TOLD, popup).address, link)
    assert.equal(ask(launchOption.TELL), null, "a launch a reply has told about is not told again")
    const moved = opens("https://zoom.example.test/wc", [["requestfailed", link], ["request", "https://zoom.example.test/wc"]])
    assert.equal(ask(launchOption.TELL, moved), null, "a launch the new tab has already left is not waiting")

    const bare = opens("about:blank", [["requestfailed", link]])
    await new Promise(setImmediate)
    assert.deepEqual(ask(launchOption.TELL, bare), { scheme: "zoomus", host: "zoom.example.test", elsewhere: false }, "a blank tab pointed at the link names the page that opened it")

    const last = marks()
    page.url = () => "about:blank"
    process.env.PWTEST_DAEMON_SESSION_DIR = path.join(folder, "gone")
    attempt()
    await new Promise(setImmediate)
    process.env.PWTEST_DAEMON_SESSION_DIR = folder
    assert.equal(marks(), last, "a mark that cannot be written stops nothing")
    assert.deepEqual(ask(launchOption.TELL), { scheme: "zoomus", host: "unknown", elsewhere: false })
  } finally {
    if (before === undefined) delete process.env.PWTEST_DAEMON_SESSION_DIR
    else process.env.PWTEST_DAEMON_SESSION_DIR = before
  }
})

const skipReal = process.env.DESK_BROWSER_SOURCE_ONLY === "1" ? "source-only browser tests" : process.env.DESK_TEST_PLAYWRIGHT_CORE ? false : "needs DESK_TEST_PLAYWRIGHT_CORE"

function realBrowser(preferInstalled = false) {
  const env = browserEnv(process.env.HOME)
  const playwright = require(process.env.DESK_TEST_PLAYWRIGHT_CORE)
  const options = { headless: true, env }
  if (preferInstalled) {
    const discovery = require("../../../../../plugins/desk/mcp/web-browser-discovery.cjs")
    const exists = (file) => { try { return fs.statSync(file).isFile() } catch { return false } }
    const browser = discovery.channelBrowserSelection("msedge", process.platform, env, exists).executablePath
      || discovery.channelBrowserSelection("chrome", process.platform, env, exists).executablePath
    if (browser) options.executablePath = browser
  }
  return (root) => playwright.chromium.launchPersistentContext(path.join(root, "profile"), options)
}

// A real Chromium against local pages that mimic desktop-app launchers (set DESK_TEST_PLAYWRIGHT_CORE to a playwright-core folder).
// Each pattern is one real launcher's: Zoom's button (shown a moment after the launch), a timer that falls back when the app never takes focus, and a page that
// points itself at an app address on load (Teams, Slack, Figma).
test("a page that tries to open an app is refused, and its web path is taken whichever launcher pattern it uses", { skip: skipReal, timeout: 120000 }, async () => {
  const http = await import("node:http")
  const launch = realBrowser()
  const pages = {
    "/timer": `<title>Opening</title><h1>Opening the app</h1><script>
      var blurred = false; window.addEventListener("blur", function () { blurred = true }); document.addEventListener("visibilitychange", function () { blurred = true })
      location.href = "zoomus://zoom.us/join?confno=SECRET_QUERY"
      setTimeout(function () { if (!blurred) location.replace("/web") }, 500)</script>`,
    "/button": `<title>Join</title><h1>Join</h1><a href="/download">Download the app</a><button id=app>Open the app</button>
      <button onclick="location.href='/web'">Continue in browser</button><script>
      var frame = document.createElement("iframe"); frame.src = "slack://open?team=SECRET_QUERY"; document.body.appendChild(frame)</script>`,
    "/onload": `<title>Open</title><h1>Open</h1><a href="/web">Use the web app instead</a><script>location = "msteams:/l/chat/0/0?x=SECRET_QUERY"</script>`,
    "/late": `<title>Join</title><h1>Joining</h1><script>location.href = "zoomus://zoom.us/join"
      setTimeout(function () { var b = document.createElement("button"); b.textContent = "Join from browser"; b.onclick = function () { location.href = "/web" }; document.body.appendChild(b) }, 1200)</script>`,
    "/none": `<title>Open</title><h1>Waiting for the app</h1><a href="/download">Download the app</a><script>location.href = "figma://file/x"</script>`,
    "/web": "<title>web</title><h1>Opened in the browser</h1>",
    "/plain": "<title>plain</title><h1>No app here</h1><a href=\"/web\">Continue</a>"
  }
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(pages[request.url.split("?")[0]] ?? "<title>other</title>")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const root = await mkTempRoot("auth-launcher-real-")
  const context = await launch(root)
  const site = `http://127.0.0.1:${server.address().port}`
  const handed = fakeOpener()
  const adapter = auth.create(context, root, 20000, { opener: handed.opener })
  try {
    const timer = await adapter.call(["goto", site + "/timer"])
    assert.equal(timer.appLaunch.how, "page", "a timer fallback runs because the launch failed like an app that is not installed")
    assert.deepEqual(timer.appLaunch.refused, ["zoomus"])
    assert.equal(timer.appLaunch.by, "127.0.0.1")
    assert.match(timer.text, /Opened in the browser/u)
    assert.equal(timer.change, "navigated")

    const button = await adapter.call(["goto", site + "/button"])
    assert.deepEqual([button.appLaunch.how, button.appLaunch.refused, button.appLaunch.followed], ["followed", ["slack"], { role: "button", name: "Continue in browser" }])
    assert.match(button.text, /Opened in the browser/u)
    assert.match(button.page.url, /\/web$/u)

    const onload = await adapter.call(["goto", site + "/onload"])
    assert.deepEqual([onload.appLaunch.how, onload.appLaunch.refused, onload.appLaunch.followed], ["followed", ["msteams"], { role: "link", name: "Use the web app instead" }])
    assert.match(onload.text, /Opened in the browser/u)

    const late = await adapter.call(["goto", site + "/late"])
    assert.deepEqual([late.appLaunch.how, late.appLaunch.followed.name], ["followed", "Join from browser"], "a web option the page shows after the launch is found too")
    assert.match(late.text, /Opened in the browser/u)

    const none = await adapter.call(["goto", site + "/none"])
    assert.equal(none.appLaunch.how, "none")
    assert.deepEqual(none.appLaunch.refused, ["figma"])
    assert.equal(none.appLaunch.webOption, undefined, "a download link is not a web option")
    assert.deepEqual(none.appLaunch.next, [["wait", "<text you expect>"], ["snapshot", "--interactive"], ["open-app"]])
    assert.match(none.appLaunch.note, /run \["open-app"\]: the figma: link from 127\.0\.0\.1 then opens on the person's screen, in their account\.$/u)
    assert.equal(vagueFailuresIn(none.appLaunch.note).length, 0)
    for (const reply of [timer, button, onload, late, none]) assert.equal(JSON.stringify(reply.appLaunch).includes("SECRET_QUERY"), false)

    assert.equal((await adapter.call(["open-app"])).openApp.handedOver, true)
    assert.match(handed.runs[0].args.at(-1), /^figma:/u, "the real link is held in memory for the command")

    const plain = await adapter.call(["goto", site + "/plain"])
    assert.equal(plain.appLaunch, undefined, "a page that opens no app carries no report")
    assert.equal((await adapter.call(["snapshot"])).appLaunch, undefined)
  } finally {
    await adapter.close().catch(() => {})
    await context.close().catch(() => {})
    server.close()
  }
})

test("in a real page, a click that does nothing says so, one that changes the page or leaves it says that, and a stuck wait stops early", { skip: skipReal, timeout: 120000 }, async () => {
  const http = await import("node:http")
  const launch = realBrowser()
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(request.url.startsWith("/next") ? "<title>Next page</title><h1>Arrived</h1>" :
      `<title>Start page</title><h1>Start</h1><button id=quiet>Use the web app</button><button id=grow onclick="document.body.insertAdjacentHTML('beforeend','<p>Panel opened</p>')">Open panel</button><a href="/next">Go next</a>`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const root = await mkTempRoot("auth-change-real-")
  const context = await launch(root)
  const adapter = auth.create(context, root, 30000, { stuckMs: 2000 })
  const refFor = (result, name) => {
    const found = []
    ;(function walk(node) { if (node.ref && (node.children || []).some((child) => child.text === name)) found.push(node.ref); (node.children || []).forEach(walk) })(result.snapshot)
    return found[0]
  }
  try {
    const opened = await adapter.call(["goto", `http://127.0.0.1:${server.address().port}/`])
    assert.equal(opened.page.title, "Start page")
    const first = await adapter.call(["click", refFor(opened, "Use the web app")])
    assert.equal(first.change, "none")
    const second = await adapter.call(["click", refFor(first, "Use the web app")])
    assert.equal(second.change, "none")
    assert.match(second.changeNote, /no navigation and no visible change/u)
    const grown = await adapter.call(["click", refFor(second, "Open panel")])
    assert.equal(grown.change, "changed")
    const moved = await adapter.call(["click", refFor(grown, "Go next")])
    assert.equal(moved.change, "navigated")
    assert.equal(moved.page.title, "Next page")
    const started = Date.now()
    const stuck = await adapter.call(["wait", "never shows"])
    assert.ok(Date.now() - started < 10000)
    assert.ok(stuck.waited.stuck)
  } finally {
    await adapter.close()
    server.close()
  }
})

test("in a real page, eval runs functions and expressions as given, with or without an element, and the other formerly refused commands work", { skip: skipReal, timeout: 120000 }, async () => {
  const http = await import("node:http")
  const launch = realBrowser()
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(`<title>Scripts</title><button id=go>Go</button><script>console.warn("heads up")</script>`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const root = await mkTempRoot("auth-eval-real-")
  const context = await launch(root)
  const adapter = auth.create(context, root, 30000, {})
  try {
    const opened = await adapter.call(["goto", `http://127.0.0.1:${server.address().port}/`])
    assert.equal((await adapter.call(["eval", "async () => document.title"])).result, "Scripts")
    assert.equal((await adapter.call(["eval", "document.title.length"])).result, 7)
    assert.equal((await adapter.call(["eval", "() => ({ a: [1, 2] })"])).result.a[1], 2)
    const button = opened.text.match(/button \[ref=(e\d+)\]/u)?.[1]
    assert.equal((await adapter.call(["eval", "(el) => el.id", button])).result, "go")
    assert.equal((await adapter.call(["localstorage-set", "k", "v"])).result, null)
    assert.equal((await adapter.call(["localstorage-get", "k"])).result, "v")
    assert.deepEqual((await adapter.call(["localstorage-list"])).result, { k: "v" })
    assert.equal((await adapter.call(["run-code", "async (page) => page.title()"])).result, "Scripts")
    assert.equal((await adapter.call(["console", "warning"])).result[0].text, "heads up")
    await adapter.call(["press", " "])
    await assert.rejects(adapter.call(["eval", "() => { throw new Error('nope') }"]), /AUTH_SCRIPT_FAILED.*nope/u)
  } finally {
    await adapter.close()
    server.close()
  }
})

test("an enterprise SSO page's Continue is pressed once when cookies were not copied (cookiesLocked), and the reply says whether Entra renewed the session or needs a person", async () => {
  for (const [end, state] of [["https://github.com/teams-example/app/pull/1", "renewed"], ["https://login.microsoftonline.com/common/oauth2/authorize", "needs_person"]]) {
    const native = fakeDriver({ packet: buttonSnapshot("Continue") })
    let url = "https://github.com/enterprises/example/sso?return_to=x"
    native.page.url = () => url
    native.page.goto = async () => { native.calls.push(["goto"]) }
    const adapter = auth.create(native.context, await mkTempRoot("auth-sso-"), 8000, { ...ONCE, cookiesLocked: true })
    const original = native.page.locator
    try {
      const pending = adapter.call(["goto", "https://github.com/teams-example/app/pull/1"])
      setTimeout(() => { url = end }, 300)
      const reply = await pending
      assert.equal(reply.sso.state, state)
      assert.equal(clicks(native), 1)
    } finally { void original; await adapter.close() }
  }
})

test("an SSO page that never leaves after Continue is reported as stalled (cookiesLocked), and a Continue that cannot be pressed adds no SSO report", async () => {
  const stuck = fakeDriver({ packet: buttonSnapshot("Continue") })
  stuck.page.url = () => "https://github.com/enterprises/example/sso"
  const stuckAdapter = auth.create(stuck.context, await mkTempRoot("auth-sso-stalled-"), 8000, { ...ONCE, cookiesLocked: true })
  try {
    const reply = await stuckAdapter.call(["goto", "https://github.com/enterprises/example/sso"])
    assert.equal(reply.sso.state, "stalled")
    assert.match(reply.sso.keepWorking, /press Continue once more/u)
    assert.equal(clicks(stuck), 1, "Continue is pressed once, not retried")
  } finally { await stuckAdapter.close() }

  const refused = fakeDriver({ packet: buttonSnapshot("Continue") })
  refused.page.url = () => "https://github.com/enterprises/example/sso"
  for (const handle of refused.handles.values()) handle.click = async () => { throw new Error(PASSWORD) }
  const refusedAdapter = auth.create(refused.context, await mkTempRoot("auth-sso-refused-"), 8000, { ...ONCE, cookiesLocked: true })
  try {
    const reply = await refusedAdapter.call(["goto", "https://github.com/enterprises/example/sso"])
    assert.equal(reply.sso, undefined, "no SSO state is claimed when Continue was never pressed")
    assert.equal(JSON.stringify(reply).includes(PASSWORD), false)
    assert.equal(clicks(refused), 0)
  } finally { await refusedAdapter.close() }
})

const HELD = (address) => (error) => {
  assert.match(error.message, /^Run that step again only if it was meant to (?:sign out|switch accounts|sign in): Desk held back its GitHub request\. Everything else the step did has already happened/u)
  assert.ok(error.message.includes(`Held back: ${address}. `), error.message)
  assert.match(error.message, /gh or the GitHub API/u)
  assert.match(error.message, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
  assert.match(error.message, /browser: "fresh"/u)
  assert.equal(error.message.includes("SECRET_TOKEN_2730"), false)
  assert.equal(auth.safeFailure(error).code, "AUTH_GITHUB_SESSION_PROTECTED")
  assert.deepEqual(vagueFailuresIn(error.message), [])
  return true
}
// Asks for `url` as the page would; true when the request went on to GitHub.
function githubAsks(native, url) {
  const requestId = "req-" + native.calls.length
  native.browserCdp.emit("Fetch.requestPaused", { requestId, request: { url } })
  const answer = native.calls.find((call) => call[0] === "browser-cdp" && call[2]?.requestId === requestId)
  if (answer[1] === "Fetch.failRequest") assert.equal(answer[2].errorReason, "Aborted")
  return answer[1] === "Fetch.continueRequest"
}
// A tab whose navigation asks GitHub for the address, or for where it redirects.
function navigates(native, redirects = {}) {
  native.page.goto = async (url) => {
    native.calls.push(["goto", url])
    if (!githubAsks(native, redirects[url] || url)) throw new Error("page.goto: net::ERR_ABORTED")
  }
}

test("in mine, the first GitHub request that can sign the person out is held back and told, and the same command again goes ahead (#2730)", async () => {
  for (const url of [
    "https://github.com/switch_account?token=SECRET_TOKEN_2730",
    "https://github.com/logout",
    "https://github.com/login?return_to=SECRET_TOKEN_2730",
    "https://github.com/session",
    "https://github.com/sessions/switch",
    "https://github.com/orgs/microsoftopensource/sso",
    "https://github.com/orgs/microsoftopensource/saml/consume",
    "https://github.com/enterprises/microsoft/sso",
    "https://microsoft.ghe.com/switch_account",
    "http://127.0.0.1:8080/switch_account",
  ]) {
    const native = fakeDriver()
    navigates(native)
    const adapter = auth.create(native.context, await mkTempRoot("auth-gh-direct-"), 8000, { ...ONCE, githubSessionHosts: ["127.0.0.1"] })
    try {
      assert.equal((await adapter.call(["goto", "https://github.com/ourostack/desk/issues/2730"])).change, "navigated", "ordinary GitHub pages are never held")
      await assert.rejects(adapter.call(["goto", url]), HELD(url.split("?")[0]))
      const again = await adapter.call(["goto", url])
      assert.ok(again.snapshot)
      assert.equal(again.githubSession, undefined, "told once")
      // One sign-in passes through several of these addresses, so the go-ahead covers the rest of its kind, and no other kind.
      const sso = adapter.call(["goto", "https://github.com/orgs/other/saml/consume"])
      if (/logout|switch/u.test(url)) await assert.rejects(sso, HELD("https://github.com/orgs/other/saml/consume"))
      else assert.equal((await sso).githubSession, undefined)
    } finally { await adapter.close() }
  }
})

test("in mine, a redirect to single sign-on is told, and one the page starts by itself afterwards is held back and told on the next reply (#2730)", async () => {
  const native = fakeDriver({ packet: buttonSnapshot("Continue") })
  const sso = "https://github.com/orgs/example/sso"
  navigates(native, { "https://github.com/example/app": sso + "?return_to=SECRET_TOKEN_2730" })
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-redirect-"), 8000)
  try {
    await assert.rejects(adapter.call(["goto", "https://github.com/example/app"]), HELD(sso))
    await adapter.call(["snapshot"])
    assert.equal(githubAsks(native, sso), false, "looking at the page is not the agent going on")
    assert.equal((await adapter.call(["snapshot"])).githubSession, undefined, "a kind already told is not told again")
    githubAsks(native, "https://github.com/logout")
    const read = await adapter.call(["snapshot"])
    assert.match(read.githubSession, /^Run that step again only if it was meant to sign out: Desk held back its GitHub request\./u)
    assert.ok(read.snapshot, "the read itself is kept")
    assert.equal((await adapter.call(["snapshot"])).githubSession, undefined, "nothing new, nothing said")
    assert.ok((await adapter.call(["goto", "https://github.com/example/app"])).snapshot, "the same command again goes ahead")
    assert.equal(clicks(native), 0, "Continue is never pressed for the agent when the live session is shared")
  } finally { await adapter.close() }
})

test("in mine, clicks, waits, eval and run-code that reach a GitHub session address are told, and asking for that address again goes ahead (#2730)", async () => {
  const start = async () => {
    const native = fakeDriver({ packet: buttonSnapshot("Sign out") })
    navigates(native)
    return { native, adapter: adapterFor(native, await mkTempRoot("auth-gh-fetch-"), 8000) }
  }
  const button = async (adapter) => (await adapter.call(["snapshot"])).text.match(/\[ref=(e\d+)\]/u)[1]

  // A click: the button's ref is new after another snapshot, and it is still the same request.
  const clicked = await start()
  try {
    const answers = []
    const handle = clicked.native.handles.get(104)
    handle.click = async () => { answers.push(githubAsks(clicked.native, "https://github.com/logout")) }
    await assert.rejects(clicked.adapter.call(["click", await button(clicked.adapter)]), HELD("https://github.com/logout"))
    await clicked.adapter.call(["click", await button(clicked.adapter)])
    assert.deepEqual(answers, [false, true])
  } finally { await clicked.adapter.close() }

  // A wait keeps what it read and says what the page asked for meanwhile.
  const waited = await start()
  try {
    setTimeout(() => githubAsks(waited.native, "https://github.com/logout"), 50)
    const reply = await waited.adapter.call(["wait", "0.2"])
    assert.ok(reply.snapshot)
    assert.match(reply.githubSession, /Held back: https:\/\/github\.com\/logout\./u)
  } finally { await waited.adapter.close() }

  // A script that swallows the failed request, and one that throws on it.
  const scripted = await start()
  try {
    scripted.native.page.evaluateHandle = async () => ({ dispose: async () => {} })
    scripted.native.page.evaluate = async () => githubAsks(scripted.native, "https://github.com/sessions/switch") ? "went" : "swallowed"
    const script = ["eval", "() => 'swallowed'"]
    await assert.rejects(scripted.adapter.call(script), HELD("https://github.com/sessions/switch"))
    assert.equal((await scripted.adapter.call(script)).result, "went")
  } finally { await scripted.adapter.close() }
  const thrown = await start()
  try {
    const script = ["run-code", "async (page) => { await page.goto('https://github.com/login') }"]
    await assert.rejects(thrown.adapter.call(script), HELD("https://github.com/login"))
    assert.deepEqual((await thrown.adapter.call(script)).page, { url: "https://app.example.test/work" })
  } finally { await thrown.adapter.close() }
})

test("a GitHub request that starts after its command returned goes ahead once its note is read, and opens no other kind", async () => {
  const native = fakeDriver({ packet: buttonSnapshot("Continue") })
  navigates(native)
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-late-"), 8000)
  const button = async () => (await adapter.call(["snapshot"])).text.match(/\[ref=(e\d+)\]/u)[1]
  try {
    await adapter.call(["click", await button()])
    assert.equal(githubAsks(native, "https://github.com/login"), false)
    assert.match((await adapter.call(["snapshot"])).githubSession, /meant to sign in: .*Held back: https:\/\/github\.com\/login\./u)
    await adapter.call(["click", await button()])
    assert.equal(githubAsks(native, "https://github.com/login"), true, "the click's own late request goes on")
    // A page polling sudo while the agent scrolls opens signing in, never signing out.
    assert.equal(githubAsks(native, "https://github.com/sessions/in_sudo"), true)
    await assert.rejects(adapter.call(["goto", "https://github.com/logout"]), HELD("https://github.com/logout"))
    await assert.rejects(adapter.call(["goto", "https://github.com/switch_account"]), HELD("https://github.com/switch_account"))
    assert.ok((await adapter.call(["goto", "https://github.com/logout"])).snapshot)
  } finally { await adapter.close() }
})

test("GitHub steps sent together are each told, because none was sent after reading the note", async () => {
  const native = fakeDriver()
  navigates(native)
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-parallel-"), 8000)
  try {
    const url = "https://github.com/logout"
    const both = await Promise.allSettled([adapter.call(["goto", url]), adapter.call(["goto", url])])
    for (const reply of both) HELD(url)(reply.reason)
    assert.ok((await adapter.call(["goto", url])).snapshot)
  } finally { await adapter.close() }
})

test("the GitHub note's first sentence stays short when every kind was held", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-kinds-"), 8000)
  try {
    await adapter.call(["snapshot"])
    for (const where of ["logout", "switch_account", "login"]) githubAsks(native, `https://github.com/${where}`)
    const { githubSession } = await adapter.call(["snapshot"])
    const first = githubSession.split(". ")[0] + "."
    assert.equal(first, "Run that step again only if it was meant to sign out or switch accounts or sign in: Desk held back its GitHub request.")
    assert.ok(first.length <= 120)
  } finally { await adapter.close() }
})

test("a script that waits on a held GitHub request until its time runs out says so in the timeout", async () => {
  for (const closes of [true, false]) {
    const native = fakeDriver()
    const adapter = adapterFor(native, await mkTempRoot("auth-gh-timeout-"), 300)
    native.page.evaluateHandle = async () => ({ dispose: async () => {} })
    native.page.evaluate = () => { githubAsks(native, "https://github.com/login"); return new Promise(() => {}) }
    const close = native.context.close
    if (!closes) native.context.close = async () => { throw new Error(PASSWORD) }
    await assert.rejects(adapter.call(["eval", "() => new Promise(() => {})"]), (error) => {
      assert.ok(error.message.startsWith(closes ? "AUTH_TIMEOUT: " : "AUTH_TIMEOUT_CLOSE_FAILED: "), error.message)
      assert.match(error.message, / Run that step again only if it was meant to sign in: Desk held back its GitHub request\..*Held back: https:\/\/github\.com\/login\./u)
      assert.deepEqual(vagueFailuresIn(error.message), [])
      return true
    })
    native.context.close = close
    await adapter.close().catch(() => {})
  }
})

test("a timeout with no tab left to picture still tells the held GitHub request", async () => {
  const native = fakeDriver()
  native.context.pages = () => []
  native.context.newPage = () => { githubAsks(native, "https://github.com/login"); return new Promise(() => {}) }
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-no-tab-"), 300)
  await assert.rejects(adapter.call(["tab-new"]), (error) => {
    assert.match(error.message, /^AUTH_TIMEOUT: .*\. Run that step again only if it was meant to sign in: .*Held back: https:\/\/github\.com\/login\./u)
    assert.doesNotMatch(error.message, /evidence kept/u)
    return true
  })
  await adapter.close().catch(() => {})
})

test("a command that fails for another reason leaves a held GitHub request for the next reply to tell", async () => {
  const native = fakeDriver()
  const adapter = adapterFor(native, await mkTempRoot("auth-gh-later-"), 8000)
  try {
    await adapter.call(["snapshot"])
    githubAsks(native, "https://github.com/logout")
    await assert.rejects(adapter.call(["click", "e999"]), /AUTH_TARGET_REFUSED/u)
    assert.match((await adapter.call(["snapshot"])).githubSession, /github\.com\/logout/u)
  } finally { await adapter.close() }
})

test("a mine browser whose requests cannot be watched says so, and a request answered after the browser went is let go (#2730)", async () => {
  const gone = fakeDriver()
  const goneAdapter = adapterFor(gone, await mkTempRoot("auth-gh-gone-"), 8000)
  try {
    await goneAdapter.call(["snapshot"])
    gone.browserCdp.send = async () => { throw new Error("target closed") }
    gone.browserCdp.emit("Fetch.requestPaused", { requestId: "held", request: { url: "https://github.com/logout" } })
    gone.browserCdp.emit("Fetch.requestPaused", { requestId: "ordinary", request: { url: "https://github.com/ourostack/desk" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally { await goneAdapter.close() }

  const noBrowser = fakeDriver()
  delete noBrowser.context.browser
  const noBrowserAdapter = adapterFor(noBrowser, await mkTempRoot("auth-gh-no-browser-"), 8000)
  try {
    await assert.rejects(noBrowserAdapter.call(["snapshot"]), /AUTH_READER_SETUP_FAILED/u)
  } finally { await noBrowserAdapter.close() }

  const brokenEnable = fakeDriver()
  brokenEnable.browserCdp.send = async (method) => {
    if (method === "Fetch.enable") throw new Error(PASSWORD)
    return {}
  }
  brokenEnable.browserCdp.detach = async () => { throw new Error(PASSWORD) }
  const brokenEnableAdapter = adapterFor(brokenEnable, await mkTempRoot("auth-gh-broken-enable-"), 8000)
  try {
    await assert.rejects(brokenEnableAdapter.call(["snapshot"]), (error) =>
      /AUTH_READER_SETUP_FAILED/u.test(error.message) && !error.message.includes(PASSWORD))
  } finally { await brokenEnableAdapter.close() }
})

test("goto safely retries once when a cross-origin redirect lands on about:blank, and explains persistent blank landings without leaking secrets (#2082)", async () => {
  // 1. First goto emits a cross-origin redirect and lands on about:blank; safe retry lands on the destination on the first call.
  const packet = nativeSnapshot()
  const native = fakeDriver({ packet })
  let currentUrl = "about:blank"
  let gotoCount = 0
  native.page.url = () => currentUrl
  native.page.goto = async (target, opts) => {
    native.calls.push(["goto", target, opts])
    gotoCount++
    native.page.emit("request", requestOn(native, "https://origin-b.example.test/app", { type: "document", main: true }))
    currentUrl = gotoCount === 1 ? "about:blank" : "https://origin-b.example.test/app"
  }
  const adapter = adapterFor(native, await mkTempRoot("auth-blank-retry-"), 8000)
  try {
    const reply = await adapter.call(["goto", "https://origin-a.example.test/v2/"])
    assert.equal(gotoCount, 2, "retried once when first goto landed on about:blank")
    assert.equal(reply.page.url, "https://synthetic.invalid/")
    assert.equal(reply.hint, undefined)

    // Non-http goto (file:) does not break origin tracking.
    currentUrl = "file:///synthetic/local.html"
    const fileReply = await adapter.call(["goto", "file:///synthetic/local.html"])
    assert.equal(fileReply.hint, undefined)

    // Intentional goto about:blank does not retry and clears blank-after-navigation state.
    const beforeIntentional = gotoCount
    currentUrl = "about:blank"
    const intentional = await adapter.call(["goto", "about:blank"])
    assert.equal(gotoCount, beforeIntentional + 1, "intentional about:blank is never retried")
    assert.equal(intentional.hint, undefined)
  } finally { await adapter.close() }

  // 2. Document snapshot reports about:blank even when page.url() stayed on origin B, and stays blank after the single retry.
  const blankPacket = nativeSnapshot()
  blankPacket.strings[blankPacket.documents[0].documentURL] = "about:blank"
  const persistent = fakeDriver({ packet: blankPacket })
  let persistentCalls = 0
  persistent.page.url = () => "https://origin-b.example.test/app"
  persistent.page.goto = async (target) => {
    persistentCalls++
    persistent.calls.push(["goto", target])
  }
  const persistentAdapter = adapterFor(persistent, await mkTempRoot("auth-blank-persist-"), 8000)
  try {
    const reply = await persistentAdapter.call(["goto", "https://origin-a.example.test/v2/?token=SECRET_QUERY"])
    assert.equal(persistentCalls, 2, "retries at most once")
    assert.match(reply.hint, /went blank \(about:\) after a cross-origin redirect from https:\/\/origin-a\.example\.test\/v2\//u)
    assert.match(reply.hint, /run \["goto","https:\/\/origin-a\.example\.test\/v2\/"\] again \(a navigation-only retry is safe\)/u)
    assert.equal(reply.hint.includes("SECRET_QUERY"), false)
    assert.deepEqual(vagueFailuresIn(reply.hint), [])
  } finally { await persistentAdapter.close() }

  // 3. Same-origin persistent blank landing does not claim a cross-origin redirect.
  const sameOrigin = fakeDriver({ packet: nativeSnapshot() })
  let sameOriginUrl = "about:blank"
  let sameCalls = 0
  sameOrigin.page.url = () => sameOriginUrl
  sameOrigin.page.goto = async () => { sameCalls++; sameOriginUrl = "about:blank" }
  const sameAdapter = adapterFor(sameOrigin, await mkTempRoot("auth-blank-same-"), 8000)
  try {
    const reply = await sameAdapter.call(["goto", "https://origin-a.example.test/v2/"])
    assert.equal(sameCalls, 2)
    assert.match(reply.hint, /went blank \(about:\) after navigating to https:\/\/origin-a\.example\.test\/v2\//u)
    assert.doesNotMatch(reply.hint, /cross-origin redirect/u)
    assert.deepEqual(vagueFailuresIn(reply.hint), [])
  } finally { await sameAdapter.close() }

  // 4. External app launch leaving the tab at about:blank is handled by followLaunch, not retried as a blank navigation.
  const appLaunch = fakeDriver({ packet: buttonSnapshot("Join from browser") })
  let appGotoCalls = 0
  appLaunch.page.url = () => "about:blank"
  appLaunch.page.goto = async () => { appGotoCalls++; tryLaunch(appLaunch, "msteams://l/chat/0/0") }
  appLaunch.page.waitForLoadState = () => new Promise(() => {})
  const appAdapter = adapterFor(appLaunch, await mkTempRoot("auth-blank-launch-"), 8000)
  try {
    const reply = await appAdapter.call(["goto", "https://origin-a.example.test/join"])
    assert.equal(appGotoCalls, 1, "does not retry goto when an external app launch fired")
    assert.equal(reply.appLaunch.how, "followed")
  } finally { await appAdapter.close() }
})

test("wait diagnoses about:blank after a cross-origin redirect or navigation and advises a safe goto retry (#2082)", async () => {
  const away = /fresh|desktop app|another route|another profile/iu
  // 1. Cross-origin redirect reported during goto, then tab goes blank to about:blank before wait runs.
  const cross = fakeDriver({ packet: nativeSnapshot() })
  let crossUrl = "https://origin-b.example.test/app"
  cross.page.url = () => crossUrl
  cross.page.goto = async () => { crossUrl = "https://origin-b.example.test/app" }
  const crossAdapter = auth.create(cross.context, await mkTempRoot("auth-wait-blank-cross-"), 40000, { snapshotAttempts: 1, stuckMs: 1200 })
  try {
    await crossAdapter.call(["goto", "https://origin-a.example.test/v2/?token=SECRET_QUERY"])
    crossUrl = "about:blank"
    const stuck = await crossAdapter.call(["wait", "Chat"])
    assert.equal(stuck.waited.found, false)
    assert.ok(stuck.waited.stuck)
    assert.equal(stuck.diagnosis.url, "about:")
    assert.deepEqual(stuck.diagnosis.blankAfterNavigation, { url: "https://origin-a.example.test/v2/", crossOriginRedirect: true })
    assert.match(stuck.hint, /Probably the page went blank \(about:\) after a cross-origin redirect from https:\/\/origin-a\.example\.test\/v2\//u)
    assert.match(stuck.hint, /run \["goto","https:\/\/origin-a\.example\.test\/v2\/"\] again \(a navigation-only retry is safe\), then run \["wait","<text you expect>"\]/u)
    assert.equal(JSON.stringify([stuck.diagnosis, stuck.hint]).includes("SECRET_QUERY"), false)
    assert.equal(away.test(stuck.hint), false)
    assert.deepEqual(vagueFailuresIn(stuck.hint), [])

    // go-back and go-forward clear lastGoto so returning to an initial about:blank does not trigger blankAfterNavigation.
    await crossAdapter.call(["go-back"])
    const afterBack = await crossAdapter.call(["wait", "Chat"])
    assert.equal(afterBack.diagnosis.blankAfterNavigation, undefined)
    assert.match(afterBack.hint, /finished loading without that text/u)

    await crossAdapter.call(["goto", "https://origin-a.example.test/v2/"])
    await crossAdapter.call(["go-forward"])
    const afterForward = await crossAdapter.call(["wait", "Chat"])
    assert.equal(afterForward.diagnosis.blankAfterNavigation, undefined)
  } finally { await crossAdapter.close() }

  // 2. Same-origin navigation going blank before wait diagnoses without claiming a cross-origin redirect.
  const same = fakeDriver({ packet: nativeSnapshot() })
  let sameUrl = "https://origin-a.example.test/v2/"
  same.page.url = () => sameUrl
  same.page.goto = async () => { sameUrl = "https://origin-a.example.test/v2/" }
  const sameAdapter = auth.create(same.context, await mkTempRoot("auth-wait-blank-same-"), 40000, { snapshotAttempts: 1, stuckMs: 1200 })
  try {
    await sameAdapter.call(["goto", "https://origin-a.example.test/v2/"])
    sameUrl = "about:blank"
    const stuck = await sameAdapter.call(["wait", "Chat"])
    assert.deepEqual(stuck.diagnosis.blankAfterNavigation, { url: "https://origin-a.example.test/v2/", crossOriginRedirect: false })
    assert.match(stuck.hint, /Probably the page went blank \(about:\) after navigating to https:\/\/origin-a\.example\.test\/v2\//u)
    assert.doesNotMatch(stuck.hint, /cross-origin redirect/u)
    assert.deepEqual(vagueFailuresIn(stuck.hint), [])
  } finally { await sameAdapter.close() }
})

test("sign-in pages and visible password/OTP prompts attach structured signIn guidance aware of cookiesLocked, while normal pages emit none", async () => {
  // 1. Ordinary signed-in page with a plain text input emits no signIn guidance.
  const plainPacket = nativeSnapshot({ type: "text", value: "hello" })
  const plainNative = fakeDriver({ packet: plainPacket })
  const plainAdapter = auth.create(plainNative.context, await mkTempRoot("auth-signin-plain-"), 8000, {})
  try {
    const snap = await plainAdapter.call(["snapshot"])
    assert.equal(snap.signIn, undefined, "normal signed-in pages stay quiet")
    const found = await plainAdapter.call(["find", "Password"])
    assert.equal(found.signIn, undefined)
    const inter = await plainAdapter.call(["snapshot", "--interactive"])
    assert.equal(inter.signIn, undefined)
    const navigated = await plainAdapter.call(["goto", "https://app.example.test/work"])
    assert.equal(navigated.signIn, undefined)
  } finally { await plainAdapter.close() }

  // 2. Visible password prompt on an ordinary mine copy attaches signIn with reason: "session_not_present".
  const pwdNative = fakeDriver({ packet: nativeSnapshot({ type: "password" }) })
  const pwdAdapter = auth.create(pwdNative.context, await mkTempRoot("auth-signin-pwd-"), 8000, {})
  try {
    const snap = await pwdAdapter.call(["snapshot"])
    assert.equal(snap.signIn.state, "needs_live_browser")
    assert.equal(snap.signIn.reason, "session_not_present")
    assert.equal(snap.signIn.headless, true)
    assert.match(snap.signIn.keepWorking, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
    assert.match(snap.signIn.keepWorking, /browser_context/u)
    assert.deepEqual(vagueFailuresIn(snap.signIn.note), [])
    assert.deepEqual(vagueFailuresIn(snap.signIn.keepWorking), [])
    const inter = await pwdAdapter.call(["snapshot", "--interactive"])
    assert.equal(inter.signIn.reason, "session_not_present")
    const found = await pwdAdapter.call(["find", "Password"])
    assert.equal(found.signIn.reason, "session_not_present")
  } finally { await pwdAdapter.close() }

  // 2b. A sign-in page that asks for no password or code yet may lead to an account the person is signed in to (desk#4349),
  // so it says to go on. The same address with a password box says there is no session here.
  for (const url of [
    "https://app.example.test/sign-in?next=/report",
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
  ]) {
    for (const [type, state] of [["text", "choose_account"], ["password", "needs_live_browser"]]) {
      const native = fakeDriver({ packet: nativeSnapshot({ type, value: "" }) })
      native.page.url = () => url
      const adapter = auth.create(native.context, await mkTempRoot("auth-signin-choose-"), 8000, {})
      try {
        const { signIn } = await adapter.call(["goto", url])
        assert.equal(signIn.state, state, `${type} on ${url}`)
        assert.equal(/close this context/u.test(signIn.keepWorking), state === "needs_live_browser")
        assert.match(`${signIn.note} ${signIn.keepWorking}`, /type nothing/iu)
        // Everything only the person can give, and a page that keeps coming back, ends it.
        if (state === "choose_account") for (const end of ["a password", "a code", "an approval on a phone", "a passkey", "consent", "a new account", "the same page comes back"]) assert.ok(signIn.keepWorking.includes(end), end)
        assert.deepEqual(vagueFailuresIn(signIn.note), [])
        assert.deepEqual(vagueFailuresIn(signIn.keepWorking), [])
      } finally { await adapter.close() }
    }
  }

  // 3. IdP URLs (including /login, OAuth authorize, Auth0, Entra) on a cookiesLocked copy attach reason: "cookies_locked" and never advise reopening mine.
  for (const authUrl of [
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    "https://corp.auth0.com/u/login",
    "https://id.atlassian.com/login",
    "https://app.example.test/oauth2/authorize?client_id=1",
  ]) {
    const lockedNative = fakeDriver({ packet: nativeSnapshot({ type: "text", value: "" }) })
    lockedNative.page.url = () => authUrl
    const lockedAdapter = auth.create(lockedNative.context, await mkTempRoot("auth-signin-locked-"), 8000, { cookiesLocked: true })
    try {
      const reply = await lockedAdapter.call(["goto", authUrl])
      assert.equal(reply.signIn.state, "needs_live_browser")
      assert.equal(reply.signIn.reason, "cookies_locked")
      assert.equal(reply.signIn.headless, true)
      assert.match(reply.signIn.note, /EBUSY/u)
      assert.match(reply.signIn.note, /reopening mine hits the same lock/u)
      assert.match(reply.signIn.keepWorking, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
      assert.doesNotMatch(reply.signIn.keepWorking, /open a new.*mine/iu)
      assert.deepEqual(vagueFailuresIn(reply.signIn.note), [])
      assert.deepEqual(vagueFailuresIn(reply.signIn.keepWorking), [])
    } finally { await lockedAdapter.close() }
  }

  // 3b. Non-login vendor subdomains (dashboards, docs, community, admin portals) emit no signIn.
  for (const nonIdpUrl of [
    "https://manage.auth0.com/dashboard/us/my-tenant/applications",
    "https://community.auth0.com/t/pkce-guide/12345",
    "https://developers.onelogin.com/api-docs/2/getting-started/dev-overview",
    "https://admin-12345.duosecurity.com/users",
  ]) {
    const quietNative = fakeDriver({ packet: nativeSnapshot({ type: "text", value: "" }) })
    quietNative.page.url = () => nonIdpUrl
    const quietAdapter = auth.create(quietNative.context, await mkTempRoot("auth-signin-non-idp-"), 8000, { cookiesLocked: true })
    try {
      const reply = await quietAdapter.call(["goto", nonIdpUrl])
      assert.equal(reply.signIn, undefined, `${nonIdpUrl} must not emit signIn`)
    } finally { await quietAdapter.close() }
  }

  // 3c. Readonly, disabled, aria-hidden, and new-password inputs on signed-in pages stay redacted without emitting signIn.
  for (const extraAttrs of [
    ["readonly", ""],
    ["disabled", ""],
    ["aria-hidden", "true"],
    ["autocomplete", "new-password"],
  ]) {
    const maskedPacket = nativeSnapshot({ type: "password", value: PASSWORD })
    const keyIdx = maskedPacket.strings.push(extraAttrs[0]) - 1
    const valIdx = maskedPacket.strings.push(extraAttrs[1]) - 1
    maskedPacket.documents[0].nodes.attributes[3].push(keyIdx, valIdx)
    const maskedNative = fakeDriver({ packet: maskedPacket })
    const maskedAdapter = auth.create(maskedNative.context, await mkTempRoot("auth-signin-masked-"), 8000, { cookiesLocked: true })
    try {
      const reply = await maskedAdapter.call(["snapshot"])
      assert.equal(reply.signIn, undefined, `${extraAttrs[0]}=${extraAttrs[1]} must not trigger signIn`)
      assert.equal(reply.text.includes(PASSWORD), false, "secret redaction stays intact")
    } finally { await maskedAdapter.close() }
  }

  // 4. wait timeout on a sign-in redirect with cookiesLocked: true gives Windows EBUSY guidance instead of reopening mine.
  const waitLocked = fakeDriver({ packet: nativeSnapshot({ type: "text", value: "" }) })
  waitLocked.page.url = () => "https://id.atlassian.com/login"
  const waitLockedAdapter = auth.create(waitLocked.context, await mkTempRoot("auth-wait-locked-"), 40000, { snapshotAttempts: 1, stuckMs: 1200, cookiesLocked: true })
  try {
    const stuck = await waitLockedAdapter.call(["wait", "Dashboard"])
    assert.equal(stuck.diagnosis.signIn, true)
    assert.equal(stuck.signIn.reason, "cookies_locked")
    assert.match(stuck.hint, /skipped Windows Edge's locked Cookies file \(EBUSY\)/u)
    assert.match(stuck.hint, /browser-use on Copilot, Claude in Chrome on Claude Code/u)
    assert.match(stuck.hint, /reopening mine hits the same lock while Edge is open/u)
    assert.deepEqual(vagueFailuresIn(stuck.hint), [])
  } finally { await waitLockedAdapter.close() }

  // 4b. wait timeout on a non-IdP URL showing an inline password modal reconciles hint with signIn.
  const modalWait = fakeDriver({ packet: nativeSnapshot({ type: "password" }) })
  modalWait.page.url = () => "https://app.example.test/board"
  const modalWaitAdapter = auth.create(modalWait.context, await mkTempRoot("auth-wait-modal-"), 40000, { snapshotAttempts: 1, stuckMs: 1200, cookiesLocked: true })
  try {
    const stuck = await modalWaitAdapter.call(["wait", "Dashboard"])
    assert.equal(stuck.diagnosis.signIn, false)
    assert.equal(stuck.signIn.reason, "cookies_locked")
    assert.match(stuck.hint, /visible sign-in input; follow signIn to continue in the live browser\./u)
    assert.deepEqual(vagueFailuresIn(stuck.hint), [])
  } finally { await modalWaitAdapter.close() }

  // 5. followSso landing on login.microsoft.com, federated IdP, github.com/login, or an inline password prompt reports needs_person (never renewed).
  for (const [landingUrl, usePassword] of [
    ["https://login.microsoftonline.com/common/oauth2/authorize", false],
    ["https://login.microsoft.com/common/oauth2/authorize", false],
    ["https://corp.okta.com/app/github/sso/saml", false],
    ["https://github.com/login", false],
    ["https://app.example.test/custom-auth-step", true],
  ]) {
    const ssoPacket = buttonSnapshot("Continue")
    const ssoLocked = fakeDriver({ packet: ssoPacket })
    let ssoUrl = "https://github.com/enterprises/example/sso"
    ssoLocked.page.url = () => ssoUrl
    ssoLocked.page.goto = async () => { ssoLocked.calls.push(["goto"]) }
    const ssoLockedAdapter = auth.create(ssoLocked.context, await mkTempRoot("auth-sso-locked-"), 8000, { cookiesLocked: true })
    try {
      const pending = ssoLockedAdapter.call(["goto", "https://github.com/teams-example/app/pull/1"])
      setTimeout(() => {
        ssoUrl = landingUrl
        if (usePassword) {
          // Turn the button snapshot's input into a visible password prompt after Continue.
          const doc = ssoPacket.documents[0]
          const add = (text) => ssoPacket.strings.push(text) - 1
          const row = doc.nodes.nodeType.length
          doc.nodes.parentIndex.push(2)
          doc.nodes.nodeType.push(1)
          doc.nodes.nodeName.push(add("INPUT"))
          doc.nodes.nodeValue.push(-1)
          doc.nodes.backendNodeId.push(999)
          doc.nodes.attributes.push([add("type"), add("password")])
          doc.nodes.inputValue.index.push(row)
          doc.nodes.inputValue.value.push(-1)
          doc.layout.nodeIndex.push(row)
          doc.layout.styles.push(doc.layout.styles[0].slice())
          doc.layout.bounds.push([0, 0, 100, 20])
          doc.layout.text.push(-1)
        }
      }, 250)
      const reply = await pending
      assert.equal(reply.sso.state, "needs_person", `${landingUrl} must report needs_person, never renewed`)
      assert.equal(reply.sso.reason, "cookies_locked")
      assert.equal(reply.sso.headless, true)
      assert.equal(reply.signIn, undefined, "sso report already carries sign-in routing without duplicating signIn")
    } finally { await ssoLockedAdapter.close() }
  }
})

test("in a real page, cross-origin redirect blank landing auto-recovers on first goto and delayed blanking is diagnosed by wait (#2082)", { skip: skipReal, timeout: 120000 }, async () => {
  const http = await import("node:http")
  const launch = realBrowser(true)
  let appHits = 0
  const dest = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    if (request.url === "/app") {
      appHits++
      if (appHits === 1) {
        response.end(`<title>Redirecting</title><script>location.replace("about:blank")</script>`)
        return
      }
      response.end(`<title>Chat Workspace</title><h1>Chat</h1><p>Loaded cleanly</p>`)
      return
    }
    if (request.url === "/delayed") {
      response.end(`<title>Loading</title><p>Starting</p><script>setTimeout(() => location.replace("about:blank"), 500)</script>`)
      return
    }
    response.end(`<title>Ready</title><h1>Chat</h1>`)
  })
  await new Promise((resolve) => dest.listen(0, "127.0.0.1", resolve))
  const origin = http.createServer((request, response) => {
    const target = request.url === "/delayed" ? "/delayed" : request.url === "/ready" ? "/ready" : "/app"
    response.writeHead(302, { location: `http://127.0.0.1:${dest.address().port}${target}` })
    response.end()
  })
  await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve))
  const root = await mkTempRoot("auth-cross-origin-blank-real-")
  let context
  let adapter
  try {
    context = await launch(root)
    adapter = auth.create(context, root, 30000, { stuckMs: 2000 })
    const entry = `http://127.0.0.1:${origin.address().port}`
    // 1. Cross-origin 302 whose first landing blanks to about:blank auto-recovers on the first goto call.
    const landed = await adapter.call(["goto", `${entry}/v2/`])
    assert.equal(appHits, 2, "auto-retried the navigation once after blank landing")
    assert.equal(landed.page.title, "Chat Workspace")
    assert.match(landed.text, /Chat/u)

    // 2. Cross-origin 302 that settles on origin B and later goes blank to about:blank is accurately diagnosed by wait.
    const delayed = await adapter.call(["goto", `${entry}/delayed`])
    assert.equal(delayed.page.title, "Loading")
    const stuck = await adapter.call(["wait", "Chat"])
    assert.equal(stuck.waited.found, false)
    assert.equal(stuck.diagnosis.url, "about:")
    assert.deepEqual(stuck.diagnosis.blankAfterNavigation, { url: `${entry}/delayed`, crossOriginRedirect: true })
    assert.match(stuck.hint, /went blank \(about:\) after a cross-origin redirect/u)
    assert.match(stuck.hint, /a navigation-only retry is safe/u)

    // 3. Repeating goto recovers cleanly.
    const recovered = await adapter.call(["goto", `${entry}/ready`])
    assert.match(recovered.text, /Chat/u)
  } finally {
    if (adapter) await adapter.close().catch(() => {})
    else if (context) await context.close().catch(() => {})
    origin.closeAllConnections()
    origin.close()
    dest.closeAllConnections()
    dest.close()
  }
})

test("in a real browser, mine holds back the first GitHub session request of a direct goto, form POST click, link click, eval fetch, run-code goto and 302 SSO redirect, and the same command again reaches the server (#2730)", { skip: skipReal, timeout: 120000 }, async () => {
  const http = await import("node:http")
  const launch = realBrowser(true)
  const mutatingHits = []
  const normalHits = []
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname
    if (/^\/(?:switch_account|logout|login|sessions?(?:\/|$)|orgs\/[^/]+\/(?:sso|saml)|enterprises\/[^/]+\/(?:sso|saml))/u.test(pathname)) {
      mutatingHits.push(`${request.method} ${pathname}`)
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<h1>Signed out</h1>")
      return
    }
    normalHits.push(`${request.method} ${pathname}`)
    if (pathname === "/microsoft/needs-sso/issues/new") {
      response.writeHead(302, { location: "/orgs/microsoft/sso?return_to=SECRET" })
      response.end()
      return
    }
    response.writeHead(200, { "content-type": "text/html" })
    response.end(`
      <title>Repo Page</title>
      <h1>ourostack/desk</h1>
      <form method="post" action="/switch_account"><button type="submit">Select account</button></form>
      <a href="/logout">Sign out</a>
    `)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const root = await mkTempRoot("auth-gh-guard-real-")
  let context
  let adapter
  try {
    context = await launch(root)
    // Forgets each kind's note, so every way of asking below meets it for the first time.
    const notes = {}
    const forget = () => { for (const kind of Object.keys(notes)) delete notes[kind] }
    adapter = auth.create(context, root, 30000, { githubSessionHosts: ["127.0.0.1"], notes })

    // 1. Normal repo page loads cleanly.
    const repo = await adapter.call(["goto", `${base}/ourostack/desk/issues/2730`])
    assert.equal(repo.page.title, "Repo Page")
    assert.match(repo.text, /ourostack\/desk/u)

    // 2. Direct goto to /session is held before any network request.
    await assert.rejects(adapter.call(["goto", `${base}/session?return_to=x`]), /^Run that step again only if it was meant to sign in: /u)

    // 3. Clicking a form submit button posting to /switch_account is intercepted before reaching the server.
    const selectRef = repo.text.match(/button \[ref=(e\d+)\][\s\S]*?"Select account"/u)?.[1] || repo.text.match(/button "Select account" \[ref=(e\d+)\]/u)?.[1]
    assert.ok(selectRef, `missing Select account ref in:\n${repo.text}`)
    await assert.rejects(adapter.call(["click", selectRef]), /^Run that step again only if it was meant to .*Held back: \S*\/switch_account\. /u)

    // 4. Clicking a /logout link is intercepted before reaching the server.
    const afterForm = await adapter.call(["snapshot"])
    const logoutRef = afterForm.text.match(/link \[ref=(e\d+)\][\s\S]*?"Sign out"/u)?.[1] || afterForm.text.match(/link "Sign out" \[ref=(e\d+)\]/u)?.[1]
    assert.ok(logoutRef, `missing Sign out ref in:\n${afterForm.text}`)
    await assert.rejects(adapter.call(["click", logoutRef]), /^Run that step again only if it was meant to .*Held back: \S*\/logout\. /u)

    // 5. eval fetch() and run-code page.goto() are intercepted before reaching the server.
    forget()
    await assert.rejects(adapter.call(["eval", "async () => { await fetch('/sessions/switch', { method: 'POST' }).catch(() => 'swallowed'); return 'ok'; }"]), /^Run that step again only if it was meant to .*Held back: \S*\/sessions\/switch\. /u)
    forget()
    await assert.rejects(adapter.call(["run-code", `async (page) => page.goto(${JSON.stringify(`${base}/login`)})`]), /^Run that step again only if it was meant to .*Held back: \S*\/login\. /u)

    // 6. Server 302 redirect from a normal repo URL to /orgs/microsoft/sso is aborted before hitting /orgs/microsoft/sso.
    forget()
    await assert.rejects(adapter.call(["goto", `${base}/microsoft/needs-sso/issues/new`]), /^Run that step again only if it was meant to .*Held back: \S*\/orgs\/microsoft\/sso\. /u)

    assert.deepEqual(mutatingHits, [], "nothing held back reached the server")

    // 7. The same command again goes ahead.
    await adapter.call(["goto", `${base}/microsoft/needs-sso/issues/new`])
    assert.deepEqual(mutatingHits, ["GET /orgs/microsoft/sso"])
    assert.ok(normalHits.includes("GET /ourostack/desk/issues/2730"))
    assert.ok(normalHits.includes("GET /microsoft/needs-sso/issues/new"))
  } finally {
    if (adapter) await adapter.close().catch(() => {})
    else if (context) await context.close().catch(() => {})
    server.closeAllConnections()
    server.close()
  }
})

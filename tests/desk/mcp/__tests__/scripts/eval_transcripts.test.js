import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../_remove_tree.js"

const script = fileURLToPath(new URL("../../../../../scripts/eval-transcripts.cjs", import.meta.url))
const windows = process.platform === "win32"
const run = (args, TRANSCRIPTS_KEY, env = {}) => spawnSync(process.execPath, [script, ...args], {
  encoding: "utf8", env: { ...process.env, ...env, ...(TRANSCRIPTS_KEY === undefined ? {} : { TRANSCRIPTS_KEY }) },
})
const der = (bits, half) => generateKeyPairSync("rsa", {
  modulusLength: bits, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" },
})[half].toString("base64")

function kept(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "eval-transcripts-"))
  t.after(() => removeTreeSync(dir))
  const at = (...parts) => path.join(dir, ...parts)
  const made = run(["key", at("key.pem")])
  assert.equal(made.status, 0, made.stderr)
  mkdirSync(at("temp", "keep-r1-abc", "one.raw"), { recursive: true })
  writeFileSync(at("temp", "keep-r1-abc", "one.raw", "stdout.jsonl"), "PRIVATE-WORDS\n".repeat(50000))
  writeFileSync(at("temp", "round-output"), "not a transcript folder")
  return { at, key: made.stdout.trim(), sealed: at("sealed", "keep-r1-abc.sealed") }
}

test("a sealed folder shows nothing of what it holds and opens to the same files with the private key alone", t => {
  const { at, key, sealed } = kept(t)
  if (!windows) assert.equal(statSync(at("key.pem")).mode & 0o777, 0o600)
  assert.equal(run(["key", at("key.pem")]).status, 1, "an existing private key is never replaced")
  const seal = run(["seal", at("temp"), at("sealed")], key)
  assert.equal(seal.status, 0, seal.stderr)
  assert.equal(seal.stdout, "Encrypted 1 of 1 round folders.\n")
  assert.deepEqual(readdirSync(at("sealed")), ["keep-r1-abc.sealed"])
  assert.equal(readFileSync(sealed).includes("PRIVATE-WORDS"), false)
  assert.equal(readFileSync(sealed).includes("stdout.jsonl"), false)

  const words = path.join("keep-r1-abc", "one.raw", "stdout.jsonl")
  const opened = run(["open", at("key.pem"), at("opened"), sealed])
  assert.equal(opened.status, 0, opened.stderr)
  assert.equal(readFileSync(at("opened", words), "utf8"), readFileSync(at("temp", words), "utf8"))
  assert.match(run(["open", at("key.pem"), at("opened"), sealed]).stderr, /already there/u)

  run(["key", at("other.pem")])
  assert.match(run(["open", at("other.pem"), at("wrong"), sealed]).stderr, /doesn't open with this private key/u)
  const changed = readFileSync(sealed)
  changed[changed.length - 100] ^= 1
  writeFileSync(at("changed.sealed"), changed)
  writeFileSync(at("short.sealed"), changed.subarray(0, 40))
  writeFileSync(at("other.sealed"), "something else")
  for (const [name, message] of [["changed", /cut short or changed/u], ["short", /cut short or changed/u], ["other", /not a sealed transcript file/u]]) {
    const refused = run(["open", at("key.pem"), at("refused"), at(`${name}.sealed`)])
    assert.equal(refused.status, 1, name)
    assert.match(refused.stderr, message)
  }
  assert.deepEqual(readdirSync(at("refused")), [])
  assert.equal(run(["open", at("key.pem"), at("rest"), at("short.sealed"), sealed]).status, 1)
  assert.deepEqual(readdirSync(at("rest")), ["keep-r1-abc"], "one bad file doesn't hold back the others")
})

test("a private, weak, wrong or missing key stops the run before it starts, and is never repeated in the log", t => {
  const { at, key } = kept(t)
  assert.equal(run(["check"], `${key}\n`).status, 0)
  const pem = readFileSync(at("key.pem"), "utf8")
  for (const [name, pasted, message] of [
    ["a private key file", pem, /that is a PRIVATE key/u],
    ["its contents on one line", pem.replace(/-----[^-]+-----|\n/gu, ""), /that is a PRIVATE key/u],
    ["a weak key", der(2048, "publicKey"), /isn't a public key from/u],
    ["words", "hello", /isn't a public key from/u],
    ["nothing", "", /isn't a public key from/u],
    ["no key at all", undefined, /isn't a public key from/u],
  ]) {
    const refused = run(["check"], pasted)
    assert.equal(refused.status, 1, name)
    assert.match(refused.stderr, message, name)
    if (pasted) assert.equal((refused.stdout + refused.stderr).includes(pasted.trim().slice(0, 40)), false, name)
  }
  assert.match(run(["seal", at("temp")]).stderr, /^usage:/u)
})

test("a run that never started a round has nothing to encrypt, and says so", t => {
  const { at, key } = kept(t)
  mkdirSync(at("empty"))
  const none = run(["seal", at("empty"), at("sealed")], key)
  assert.equal(none.status, 0, none.stderr)
  assert.match(none.stdout, /No round started/u)
})

test("a folder that can't be read whole ends red, names no file inside it, and doesn't hold back the others", { skip: windows || process.getuid() === 0 ? "needs a file this user can't read" : false }, t => {
  const { at, key } = kept(t)
  mkdirSync(at("temp", "keep-r2-def"))
  writeFileSync(at("temp", "keep-r2-def", "case-name.json"), "{}")
  chmodSync(at("temp", "keep-r2-def", "case-name.json"), 0)
  const seal = run(["seal", at("temp"), at("sealed")], key)
  assert.equal(seal.status, 1)
  assert.match(seal.stderr, /not encrypted whole: keep-r2-def\./u)
  assert.doesNotMatch(seal.stdout + seal.stderr, /case-name/u)
  assert.equal(run(["open", at("key.pem"), at("opened"), at("sealed", "keep-r1-abc.sealed")]).status, 0)
})

test("an archive that was cut short still opens as far as it goes and says so, and a machine without tar is named as the reason", { skip: windows ? "the stand-in tar is a shell script" : false }, t => {
  const { at, key, sealed } = kept(t)
  mkdirSync(at("bin"))
  assert.match(run(["seal", at("temp"), at("sealed")], key, { PATH: at("bin") }).stderr, /not encrypted whole: keep-r1-abc \(ENOENT\)/u)
  writeFileSync(at("bin", "tar"), "#!/bin/sh\nprintf cut\nexit 1\n", { mode: 0o755 })
  assert.match(run(["seal", at("temp"), at("sealed")], key, { PATH: at("bin") }).stderr, /not encrypted whole: keep-r1-abc\./u)
  assert.match(run(["open", at("key.pem"), at("opened"), sealed]).stderr, /tar could not unpack it whole, so .*keep-r1-abc may lack files: \S/u)
  mkdirSync(at("nothing"))
  assert.match(run(["open", at("key.pem"), at("opened"), sealed], undefined, { PATH: at("nothing") }).stderr, /may lack files: .*ENOENT/u)
})

// The caller's whole change must still be there when Desk commits the rest or reports a peer's commit (#4450).
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { symlinkSync, unlinkSync } from "node:fs"
import * as path from "node:path"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { FAILED, THEIRS, commitHere, deskHolding, git, landElsewhere, listsStaged, onDisk, realSpawn, save, withSpawn, write } from "./_other_commits.js"

const a = "notes/a.md", b = "notes/b.md", moved = "notes/moved.md", k = "notes/k.txt"
const ours = "our text\n"
const paths = [a, moved, b]
const add = (args) => args.includes("add") && args.includes("--sparse")
const history = (args) => args.includes("diff-tree") && args.includes("--stdin")
const renames = (args) => args.includes("--cached") && args.includes("--name-status")
const receipt = (args) => args.includes("--first-parent") && args.includes("--max-count=2")
const others = (args) => args.includes("--others")

async function desk(folder, files = {}) {
  const repo = await deskHolding(Object.fromEntries(Object.entries({ [a]: "a\n", [b]: "base\n", ...files }).map(([file, text]) => [folder + file, text])))
  return path.join(repo, folder)
}

async function race(root, input, ...events) {
  const spawn = (cmd, args, opts) => {
    if (cmd !== "git" || !events[0]?.[0](args)) return realSpawn(cmd, args, opts)
    const [, action, before] = events.shift()
    if (action === FAILED) return FAILED
    if (before) action()
    const result = realSpawn(cmd, args, opts)
    if (!before) action()
    return result
  }
  const answer = await withSpawn(spawn, () => save(root, input))
  assert.equal(events.length, 0, JSON.stringify(answer))
  return answer
}

for (const folder of ["", "desk/"]) {
  const where = folder || "root"
  for (const tidy of [true, false]) {
    const what = `${where} ${tidy ? "tidy" : "save"}`
    for (const different of [false, true]) test(`${what} checks an initially staged edit after two commits (different: ${different})`, async () => {
      const root = await desk(folder)
      git(root, ["mv", a, moved])
      write(root, { [b]: ours })
      git(root, ["add", b])
      const answer = await race(root, { paths, tidy },
        [listsStaged, () => landElsewhere(path.resolve(root, folder ? ".." : "."), { [folder + b]: "first\n" })],
        [history, () => {
          if (different) write(root, { [b]: THEIRS })
          git(root, ["commit", "-qm", "second", "--", b])
        }])
      assert.equal(answer.status, different ? "commit_failed" : "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${different ? a : moved}`]), "a")
      assert.equal(git(root, ["show", `:./${moved}`]), "a")
    })

    test(`${what} cannot credit a peer after the branch moves back`, async () => {
      const root = await desk(folder)
      const base = git(root, ["rev-parse", "HEAD"])
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b], tidy }, [add, () => assert.ok(commitHere(root))], [receipt, () => git(root, ["update-ref", "HEAD", base])])
      assert.notEqual(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${b}`]), "base")
      assert.equal(git(root, ["show", `:./${b}`]), ours.trim())
    })

    test(`${what} stops if the same path changed in an earlier commit and a later one`, async () => {
      const root = await desk(folder)
      git(root, ["mv", a, moved])
      write(root, { [b]: ours })
      const answer = await race(root, { paths, tidy },
        [listsStaged, () => landElsewhere(path.resolve(root, folder ? ".." : "."), { [folder + b]: "first\n" })],
        [add, () => {
          write(root, { [b]: THEIRS })
          git(root, ["commit", "-qm", "second", "--", b])
        }])
      assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${a}`]), "a")
      assert.equal(git(root, ["show", `:./${moved}`]), "a")
    })

    test(`${what} does not take a competing staged edit after an unrelated commit`, async () => {
      const root = await desk(folder)
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b], tidy },
        [listsStaged, () => git(root, ["commit", "-qm", "unrelated", "--allow-empty", "--only"])],
        [add, () => {
          write(root, { [b]: THEIRS })
          git(root, ["add", b])
        }])
      assert.notEqual(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${b}`]), "base")
      assert.equal(git(root, ["show", `:./${b}`]), THEIRS.trim())
    })

    test(`${what} rejects a competing staged symlink target`, { skip: process.platform === "win32" }, async () => {
      const root = await desk(folder)
      write(root, { [b]: ours })
      symlinkSync("a.md", path.join(root, moved))
      const answer = await race(root, { paths: [moved, b], tidy }, [add, () => {
        unlinkSync(path.join(root, moved))
        symlinkSync("b.md", path.join(root, moved))
        git(root, ["add", moved])
      }])
      assert.notEqual(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `:./${moved}`]), "b.md")
      assert.equal(git(root, ["show", `HEAD:./${b}`]), "base")
    })

    for (const restored of [false, true]) test(`${what} checks a removal while reporting the remaining edit (restored: ${restored})`, async () => {
      const root = await desk(folder, { [k]: "only here\n" })
      write(root, { ".gitignore": `${k}\n` })
      assert.ok(commitHere(root, ["add", ".gitignore"]))
      git(root, ["rm", "--cached", k])
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b, k], tidy },
        [add, () => {
          git(root, ["restore", "--staged", b])
          assert.ok(commitHere(root))
          git(root, ["add", b])
        }], [receipt, () => {
          if (restored) assert.ok(commitHere(root, ["add", "-f", k]))
        }])
      assert.equal(answer.status, "committed", JSON.stringify(answer))
      if (restored) assert.match(answer.desk_note, /put notes\/k\.txt back in Git/u)
      else assert.doesNotMatch(answer.desk_note, /notes\/k\.txt/u)
      assert.equal(git(root, ["show", `HEAD:./${b}`]), ours.trim())
    })

    test(`${what} accepts the exact final snapshot after an intervening edit was undone`, async () => {
      const root = await desk(folder)
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b], tidy }, [add, () => assert.ok(commitHere(root))], [receipt, () => {
        for (const version of [THEIRS, ours]) {
          write(root, { [b]: version })
          assert.ok(commitHere(root, ["add", b]))
        }
      }])
      assert.equal(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${b}`]), ours.trim())
    })

    test(`${what} reports a failed post-stage file check without denying the peer commit`, async () => {
      const root = await desk(folder)
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b], tidy }, [add, () => assert.ok(commitHere(root))], [others, FAILED])
      assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${b}`]), ours.trim())
    })

    for (const conflict of [true, false]) {
      test(`${what} checks a ${conflict ? "conflicting" : "matching"} partial edit after a listed file changed early`, async () => {
        const other = "notes/other.md"
        const root = await desk(folder, { [other]: "base\n" })
        git(root, ["mv", a, moved])
        write(root, { [b]: ours })
        const answer = await race(root, { paths: [...paths, other], tidy }, [listsStaged, () => {
          write(root, { [other]: THEIRS })
          git(root, ["commit", "-qm", "first", "--", other])
        }], [add, () => {
          if (conflict) write(root, { [b]: THEIRS })
          git(root, ["commit", "-qm", "second", "--", b])
        }])
        assert.equal(answer.status, conflict ? "commit_failed" : "committed", JSON.stringify(answer))
        assert.equal(git(root, ["show", `HEAD:./${conflict ? a : moved}`]), "a")
        assert.equal(git(root, ["show", `HEAD:./${b}`]), (conflict ? THEIRS : ours).trim())
        assert.equal(git(root, ["show", `:./${moved}`]), "a")
      })
    }

    test(`${what} keeps staging intact if the early comparison fails`, async () => {
      const root = await desk(folder)
      git(root, ["mv", a, moved])
      write(root, { [b]: ours })
      const answer = await race(root, { paths, tidy },
        [listsStaged, () => git(root, ["commit", "-qm", "unrelated", "--allow-empty", "--only"])], [history, FAILED])
      assert.notEqual(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${a}`]), "a")
      assert.equal(git(root, ["show", `:./${moved}`]), "a")
    })

    test(`${what} cannot rule out a peer save when the staged reread fails`, async () => {
      const root = await desk(folder)
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b], tidy }, [add, () => assert.ok(commitHere(root))], [listsStaged, FAILED])
      assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
      assert.equal(git(root, ["show", `HEAD:./${b}`]), ours.trim())
      for (const step of answer.commit.route_around.steps) git(root, step.argv.slice(3))
      assert.equal(git(root, ["status", "--porcelain"]), "")
    })

    test(`${what} names the restored removal when a later commit lands during the receipt`, async () => {
      const root = await desk(folder, { [k]: "only here\n" })
      write(root, { ".gitignore": `${k}\n` })
      assert.ok(commitHere(root, ["add", ".gitignore"]))
      git(root, ["rm", "--cached", k])
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b, k], tidy },
        [renames, () => assert.ok(commitHere(root))], [receipt, () => assert.ok(commitHere(root, ["add", "-f", k]))])
      assert.match(JSON.stringify(answer), /notes\/k\.txt/u)
      assert.doesNotMatch(JSON.stringify(answer), /already held exactly|nothing is left to do/u)
      assert.equal(await onDisk(root, k), "only here\n")
      assert.equal(git(root, ["ls-files", k]), k)
    })

    for (const when of ["early commit", "late replacement", "unknown history"]) {
      test(`${what} leaves a move staged on ${when} and an unverified edit`, async () => {
        const root = await desk(folder)
        git(root, ["mv", a, moved])
        write(root, { [b]: ours })
        const replace = () => {
          write(root, { [b]: THEIRS })
          git(root, ["commit", "-qm", "replacement", "--", b])
        }
        const events = when === "early commit"
          ? [[listsStaged, () => git(root, ["commit", "-qm", "unrelated", "--allow-empty", "--only"])], [add, replace]]
          : [[add, () => git(root, ["commit", "-qm", "peer", "--", b])], when === "late replacement" ? [(args) => args.includes("ls-files") && args.includes("-v"), replace] : [history, FAILED]]
        const answer = await race(root, { paths, tidy }, ...events)
        assert.notEqual(answer.status, "committed", JSON.stringify(answer))
        assert.equal(git(root, ["show", `HEAD:./${a}`]), "a")
        assert.equal(git(root, ["show", `:./${moved}`]), "a")
        assert.equal(git(root, ["show", `HEAD:./${b}`]), when === "unknown history" ? ours.trim() : THEIRS.trim())
      })
    }

    for (const restored of [true, false]) {
      test(`${what} notices a removal ${restored ? "restored during proof" : "left alone"} without touching the only copy`, async () => {
        const root = await desk(folder, { [k]: "only here\n" })
        write(root, { ".gitignore": `${k}\n` })
        assert.ok(commitHere(root, ["add", ".gitignore"]))
        git(root, ["rm", "--cached", k])
        write(root, { [b]: ours })
        const answer = await race(root, { paths: [b, k], tidy }, [add, () => assert.ok(commitHere(root))],
          [(args) => args.includes("ls-files") && args.includes("-v"), () => {
            if (restored) assert.ok(commitHere(root, ["add", "-f", k]))
          }])
        const said = JSON.stringify(answer)
        if (restored) {
          assert.match(said, /notes\/k\.txt/u)
          assert.doesNotMatch(said, /already held exactly|nothing is left to do/u)
        } else {
          assert.equal(answer.status, "committed", said)
          assert.doesNotMatch(said, /notes\/k\.txt/u)
        }
        assert.equal(await onDisk(root, k), "only here\n")
        assert.equal(git(root, ["ls-files", k]), restored ? k : "")
      })
    }

    test(`${what} does not guess whether an ignored removal stands when the history read fails`, async () => {
      const root = await desk(folder, { [k]: "only here\n" })
      write(root, { ".gitignore": `${k}\n` })
      assert.ok(commitHere(root, ["add", ".gitignore"]))
      git(root, ["rm", "--cached", k])
      write(root, { [b]: ours })
      const answer = await race(root, { paths: [b, k], tidy }, [add, () => assert.ok(commitHere(root))], [history, FAILED])
      assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
      assert.doesNotMatch(JSON.stringify(answer), /put .*back in Git|not committed|nothing was committed/iu)
      assert.equal(await onDisk(root, k), "only here\n")
      assert.equal(git(root, ["ls-files", k]), "")
    })
  }

  test(`${where} tidy stops before staging if the first HEAD reread fails`, async () => {
    const root = await desk(folder)
    git(root, ["mv", a, moved])
    write(root, { [b]: ours })
    let read = false
    const answer = await desk_save({
      deskRoot: root, input: { paths, tidy: true, message: "ours" }, schedulePush() {},
      spawnGit: (cmd, args, opts) => {
        if (listsStaged(args)) read = true
        if (read && args.includes("rev-parse") && args.includes("--verify") && args.includes("HEAD")) return FAILED
        return realSpawn(cmd, args, opts)
      },
    })
    assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
    assert.equal(git(root, ["show", `:./${b}`]), "base")
    assert.equal(git(root, ["show", `:./${moved}`]), "a")
  })

  for (const scenario of ["rewrite", "link", "unstaged edit"]) {
    test(`${where} tidy credits the same Git contents after ${scenario}`, { skip: scenario === "link" && process.platform === "win32" }, async () => {
      const root = await desk(folder)
      if (scenario === "link") {
        unlinkSync(path.join(root, a))
        symlinkSync("b.md", path.join(root, a))
        assert.ok(commitHere(root, ["add", a]))
      }
      git(root, ["mv", a, moved])
      write(root, { [b]: ours })
      if (scenario === "unstaged edit") {
        git(root, ["add", b])
        write(root, { [b]: "base\n" })
      }
      const answer = await race(root, { paths, tidy: true }, [add, () => {
        if (scenario === "rewrite") {
          unlinkSync(path.join(root, b))
          write(root, { [b]: ours })
        }
        assert.ok(commitHere(root))
      }])
      assert.equal(answer.status, "committed", JSON.stringify(answer))
      assert.equal(git(root, ["status", "--porcelain"]), "")
      assert.equal(git(root, ["show", `HEAD:./${moved}`]), scenario === "link" ? "b.md" : "a")
    })
  }

  for (const peer of [true, false]) {
    test(`${where} ${peer ? "peer" : "ordinary"} save credits a pattern and keeps an explicit ignored warning`, async () => {
      const root = await desk(folder, { ".gitignore": `${k}\n` })
      write(root, { [b]: ours, [k]: "only here\n" })
      const input = { paths: ["notes/*.md", k] }
      const answer = peer ? await race(root, input, [add, () => assert.ok(commitHere(root))]) : await save(root, input)
      assert.equal(answer.status, "committed", JSON.stringify(answer))
      assert.deepEqual(answer.unsaved_paths, [{ path: k, reason: "ignored" }])
      assert.equal(answer.unchanged_paths, undefined)
      assert.equal(git(root, ["show", `HEAD:./${b}`]), ours.trim())
    })
  }

  test(`${where} save counts both sides of a peer move when it commits the edit`, async () => {
    const root = await desk(folder)
    git(root, ["mv", a, moved])
    write(root, { [b]: ours })
    const answer = await race(root, { paths }, [add, () => git(root, ["commit", "-qm", "peer", "--", a, moved])])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(answer.unsaved_paths, undefined)
    assert.equal(answer.unchanged_paths, undefined)
    assert.equal(git(root, ["status", "--porcelain"]), "")
  })

  test(`${where} recovery reads the actual matches when a staged pattern cannot be checked`, async () => {
    const root = await desk(folder)
    write(root, { [b]: ours })
    const answer = await race(root, { paths: ["notes/*.md"] }, [add, () => assert.ok(commitHere(root))], [listsStaged, FAILED])
    assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
    const [log, status] = answer.commit.route_around.steps
    assert.match(git(root, log.argv.slice(3)), /our text/u)
    write(root, { [b]: THEIRS })
    assert.match(git(root, status.argv.slice(3)), /notes\/b\.md/u)
  })

  test(`${where} a peer receipt cannot credit a conflicting supplied file outside the index`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }]
    const answer = await race(root, { files }, [renames, () => {
      assert.ok(commitHere(root))
      landElsewhere(path.resolve(root, folder ? ".." : "."), { [folder + b]: THEIRS })
    }])
    assert.notEqual(answer.status, "committed", JSON.stringify(answer))
    assert.match(JSON.stringify(answer), /notes\/b\.md/u)
    assert.equal(await onDisk(root, b), "base\n")
  })

  test(`${where} a partial save cannot credit a conflicting supplied file outside the index`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }, { path: moved, content: ours }]
    const answer = await race(root, { files }, [renames, () => {
      git(root, ["commit", "-qm", "peer", "--", a])
      landElsewhere(path.resolve(root, folder ? ".." : "."), { [folder + b]: THEIRS })
    }])
    assert.notEqual(answer.status, "committed", JSON.stringify(answer))
    assert.equal(git(root, ["ls-tree", "--name-only", "HEAD", moved]), "")
    assert.equal(git(root, ["show", `:./${moved}`]), ours.trim())
  })

  test(`${where} a peer replacing supplied bytes during the file check gets no credit`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }]
    let staged = false, checked = false, replaced = false
    const answer = await desk_save({
      deskRoot: root, input: { files, message: "ours" }, schedulePush() {},
      spawnGit: (cmd, args, opts) => {
        if (checked && !replaced && args.includes("rev-parse") && args.includes("HEAD")) {
          write(root, { [b]: THEIRS })
          assert.ok(commitHere(root, ["add", b]))
          replaced = true
        }
        const result = realSpawn(cmd, args, opts)
        if (add(args)) {
          assert.ok(commitHere(root))
          staged = true
        }
        if (staged && others(args)) checked = true
        return result
      },
    })
    assert.ok(replaced)
    assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
    assert.match(answer.commit.reason, /notes\/b\.md/u)
    assert.equal(git(root, ["show", `HEAD:./${b}`]), THEIRS.trim())
  })

  test(`${where} a partial save finishes after a peer restores the supplied version`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }, { path: moved, content: ours }]
    const answer = await race(root, { files },
      [listsStaged, () => landElsewhere(path.resolve(root, folder ? ".." : "."), { [folder + b]: THEIRS })],
      [add, () => {
        git(root, ["commit", "-qm", "peer", "--", a, b])
      }])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    for (const file of files) assert.equal(git(root, ["show", `${answer.desk_commit}:./${file.path}`]), file.content.trim())
  })

  for (const failure of ["ls-tree", "hash-object"]) test(`${where} unreadable supplied content stops the commit before it can give a false receipt (${failure})`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }]
    const answer = await desk_save({
      deskRoot: root, input: { files, message: "ours" }, schedulePush() {},
      spawnGit: (cmd, args, opts) => args.includes(failure) ? FAILED : realSpawn(cmd, args, opts),
    })
    assert.equal(answer.status, "commit_unknown", JSON.stringify(answer))
    assert.equal(git(root, ["show", `HEAD:./${a}`]), "a")
    assert.equal(git(root, ["show", `:./${a}`]), ours.trim())
  })

  test(`${where} exact supplied files committed on either side of the initial listing count together`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: ours }]
    const answer = await race(root, { files },
      [(args) => args.includes("--ignore-submodules=dirty"), () => git(root, ["commit", "-qm", "first", "--", a]), true],
      [add, () => assert.ok(commitHere(root))])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    for (const file of files) assert.equal(git(root, ["show", `${answer.desk_commit}:./${file.path}`]), ours.trim())
  })

  for (const first of [false, true]) test(`${where} credits a pre-staged glob when its peer commits after the untracked check (first commit: ${first})`, async () => {
    const root = await desk(folder)
    if (first) git(root, ["update-ref", "-d", "HEAD"])
    write(root, { [a]: ours })
    git(root, ["add", a])
    const answer = await race(root, { paths: ["notes/*.md"] },
      [renames, () => {}], [(args) => args.includes("--others"), () => assert.ok(commitHere(root))])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(answer.unsaved_paths, undefined)
    assert.equal(git(root, ["show", `HEAD:./${a}`]), ours.trim())
  })

  for (const boundary of [add, renames]) test(`${where} save names the peer snapshot containing every supplied file after ${boundary.name}`, async () => {
    const root = await desk(folder)
    const files = [{ path: a, content: ours }, { path: b, content: "base\n" }]
    const answer = await race(root, { files }, [boundary, () => {
      write(root, { [b]: THEIRS })
      assert.ok(commitHere(root, ["add", b]))
      write(root, { [b]: "base\n" })
      assert.ok(commitHere(root, ["add", b]))
    }])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.ok(answer.desk_commit)
    for (const file of files) assert.equal(git(root, ["show", `${answer.desk_commit}:./${file.path}`]), file.content.trim())
  })
}

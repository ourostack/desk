M=plugins/desk/mcp
run(){ echo "#### $1"; (cd pr; git diff --stat); (cd pr/$M; T=../../../tests/desk/mcp/__tests__; node --import $T/_isolated_env.mjs --test --test-reporter=spec --test-name-pattern="an ordinary move is refused|deferred" $T/tools/deferred_log_then_archive.test.js 2>&1 | grep '✖\|✔\|^ℹ \(tests\|pass\|fail\)\|Error' | head -60 || true); (cd pr; git checkout -q HEAD -- plugins); }
run "head"
sed -i 's/else if (stagePaths(root, \[rel\], spawnGit).ok) commitPaths/else if (stagePaths(root, [rel], spawnGit)) commitPaths/' pr/$M/src/tools/task-log.js; run "ordinary commitOwnLog ignores a failed stage"
cp main/$M/src/tools/task-log.js pr/$M/src/tools/task-log.js; cp main/$M/src/runtime/log-entries.js pr/$M/src/runtime/; cp main/$M/src/runtime/append-lane.js pr/$M/src/runtime/; run "main's log source"
echo "#### recovery, correct only"; W=$(pwd); for d in pr old main; do echo "## $d"; node probe/_probe/recover3.mjs "$W/$d" "$W/t-$d" '^[ABCEFI]' 2>&1 || true; done

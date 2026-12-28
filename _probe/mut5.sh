M=plugins/desk/mcp
run(){ echo "#### $1"; (cd pr; git diff --stat); (cd pr/$M; T=../../../tests/desk/mcp/__tests__; node --import $T/_isolated_env.mjs --test --test-reporter=spec $T/$2 2>&1 | sed -n '/^ℹ tests/,$p' | grep '^✖\|^ℹ \(tests\|pass\|fail\|skipped\)' || true); (cd pr; git checkout -q HEAD -- plugins); }
run "recovery tests, head" runtime/local_recovery.test.js
(cd pr; git fetch -q --depth=1 origin 20be6b236e2eef9ff6852dea00aacc4fad016e0b; git checkout -q FETCH_HEAD -- $M/scripts/local-recovery.js); run "recovery tests, 20be6b236's local-recovery.js" runtime/local_recovery.test.js
(cd pr; git reset -q --hard)
run "archive tests, head" tools/deferred_log_then_archive.test.js
sed -i 's/else if (stagePaths(root, \[rel\], spawnGit).ok) commitPaths/else if (stagePaths(root, [rel], spawnGit)) commitPaths/' pr/$M/src/tools/task-log.js; run "archive tests, failed stage ignored" tools/deferred_log_then_archive.test.js

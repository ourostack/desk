W=$(pwd -W 2>/dev/null || pwd)
M=plugins/desk/mcp
run(){ echo "#### $1"; (cd pr/$M; T=../../../tests/desk/mcp/__tests__; node --import $T/_isolated_env.mjs --test --test-reporter=spec $T/tools/deferred_log_then_archive.test.js $T/runtime/local_recovery.test.js $T/runtime/log_entries.test.js 2>&1 | sed -n '/^ℹ tests/,$p' | grep '^✖\|^ℹ \(tests\|pass\|fail\|skipped\)' || true); (cd pr; git checkout -q HEAD -- plugins); }
cd "$W"
run "head as it is"
(cd pr; git checkout -q 31733dcc968052d1d59d031e27785c068dc09dca -- $M/src/tools/task-log.js $M/src/runtime/log-entries.js); run "without the finding 2 fix"
(cd pr; git checkout -q a55696b5e492c159c62d37ef9b5e4114288cc1f0 -- $M/scripts/local-recovery.js); run "without the recovery fix"
sed -i 's/return times(after) > times(before)/return true/' pr/$M/scripts/local-recovery.js; (cd pr; git diff --stat); run "recovery trusts the marker"
sed -i 's/return times(after) > times(before)/return times(after) > 0/' pr/$M/scripts/local-recovery.js; (cd pr; git diff --stat); run "recovery ignores the earlier count"

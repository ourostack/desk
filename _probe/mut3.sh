M=plugins/desk/mcp
run(){ echo "#### $1"; (cd pr/$M; T=../../../tests/desk/mcp/__tests__; node --import $T/_isolated_env.mjs --test --test-reporter=spec $T/runtime/local_recovery.test.js 2>&1 | sed -n '/^ℹ tests/,$p' | grep '^✖\|^ℹ \(tests\|pass\|fail\|skipped\)' || true); (cd pr; git checkout -q HEAD -- plugins); }
run "head as it is"
cp old/$M/scripts/local-recovery.js pr/$M/scripts/local-recovery.js; (cd pr; git diff --stat); run "without the fix (7b374294b's local-recovery.js)"

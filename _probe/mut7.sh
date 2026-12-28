M=plugins/desk/mcp
run(){ echo "#### $1"; (cd pr; git diff --stat); (cd pr/$M; T=../../../tests/desk/mcp/__tests__; node --import $T/_isolated_env.mjs --test --test-reporter=spec $T/$2 2>&1 | sed -n '/^ℹ tests/,$p' | grep '^✖\|^ℹ \(tests\|pass\|fail\|skipped\)' || true); (cd pr; git checkout -q HEAD -- plugins); }
run "recovery tests, head" runtime/local_recovery.test.js
cp prev/$M/scripts/local-recovery.js pr/$M/scripts/local-recovery.js; run "recovery tests, 7d1c7d101's local-recovery.js" runtime/local_recovery.test.js

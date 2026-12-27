@echo off
set PROF_OUT=%CD%\prof.json
node --import ./tests/desk/mcp/__tests__/_isolated_env.mjs --import ./probe3863/prof.mjs --test-reporter=tap tests/desk/mcp/__tests__/runtime/crew_sync.test.js > tap.txt 2>&1
echo exit %ERRORLEVEL%

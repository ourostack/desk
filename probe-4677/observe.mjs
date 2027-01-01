import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

assert.equal(process.ppid, 1)
assert.equal(readFileSync('/proc/1/comm', 'utf8').trim(), 'tini')
const manifest = name => JSON.parse(readFileSync(`plugins/desk/${name}.json`, 'utf8'))
const version = manifest('.claude-plugin/plugin').version
const mcp = manifest('mcp/package')
console.log(`Desk ${version} | MCP ${mcp.version} | Node ${process.version} (${mcp.engines.node}) | ${process.platform}/${process.arch}`)
writeFileSync('home/.gitconfig', '[init]\n defaultBranch = main\n[user]\n name = Observer\n email = observer@example.invalid\n[maintenance]\n auto = false\n[gc]\n auto = 0\n')
const [row, ...args] = process.argv.slice(2)
assert.ok(['hold', 'archive', 'sync'].includes(row))
const result = spawnSync(process.execPath, [`${row}.mjs`, ...args], { stdio: 'inherit', timeout: 840000 })
assert.equal(result.status, 0, result.error?.message ?? result.signal ?? 'probe failed')
const children = () => readdirSync('/proc').filter(n => /^\d+$/.test(n) && n !== '1' && Number(n) !== process.pid)
for (let n = 0; n < 400 && children().length; n++) await delay(50)
console.log(`Desk ${version} | ${row} | children remaining: ${children().length}`)
assert.deepEqual(children(), [])

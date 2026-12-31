import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { git, mkShared } from "./_sync_delivery.js"
import { mkTempRoot } from "../_temp_roots.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { awaitBoot, bootPaths, bootKey, withStartupBoot } from "../../../../../plugins/desk/mcp/src/runtime/startup-boot.js"
import { resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { setTimeout as pause } from "node:timers/promises"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
for (const host of ["claude", "copilot"]) {
  test(`${host}: registered hook syncs the returning machine before reading the next step`, async () => {
    const { desk, elsewhere } = await mkShared()
    const home = await mkTempRoot("linux-boot-")
    const env = {
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: join(home, "state"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
      DESK: desk, PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: desk, DESK_BOOT_VERSION_CHECK: "0",
    }
    const step = async () => (await desk_status({deskRoot: desk, env})).active_tasks.tracks.find(t => t.track === "ops").tasks[0].next_step
    const task = {track:"ops", slug:"ship"}
    const writer = {deskRoot:elsewhere, schedulePush:()=>{}}
    await task_create({...writer, input:{...task, title:"Ship",body:"**Next step:** prepare the parcel\n"}})
    git(elsewhere, ["push", "origin", "main"])
    git(desk, ["pull", "--ff-only"])
    for (const folder of ["_meta","_archive"]) mkdirSync(join(desk,folder), {recursive:true})
    await task_update({...writer, input:{...task, next_step:"collect the receipt"}})
    git(elsewhere, ["push","origin","main"])
    const saved = git(elsewhere, ["rev-parse","HEAD"])
    assert.notEqual(git(desk, ["rev-parse","HEAD"]),saved)
    const before = await step()
    assert.equal(before,"prepare the parcel")
    const copilot = host==="copilot"
    const hooks = JSON.parse(readFileSync(join(plugin,"hooks",copilot?"copilot-hooks.json":"hooks.json"),"utf8")).hooks
    const command = copilot ? hooks.sessionStart[0].bash : hooks.SessionStart[0].hooks[0].command
    const id = "11111111-1111-4111-8111-111111111111"
    const input = JSON.stringify(copilot ? {cwd:desk,sessionId:id,source:"new"} : {cwd:desk,session_id:id,source:"startup",hook_event_name:"SessionStart"})
    const child = spawnSync(copilot?"bash":"sh",["-c",command],{cwd:desk,env,input,encoding:"utf8",timeout:30000})
    assert.equal(child.status,0,child.stderr)
    const response = JSON.parse(child.stdout)
    const context = (copilot ? response : response.hookSpecificOutput).additionalContext
    const key = bootKey(copilot ? {sessionId:id} : {folder:desk})
    const stateDir = resolveDeskStateDir({env})
    const {boot, reason} = await awaitBoot({paths:bootPaths({stateDir,key}),waitMs:30000})
    assert.ok(boot,reason)
    assert.match(boot.text,/collect the receipt/)
    const serve = withStartupBoot({callTool:async () => ({content:[]}), env:copilot?{...env,COPILOT_AGENT_SESSION_ID:id}:env,cwd:desk,stateDir,allowInTest:true})
    const reply = await serve({name:"desk_status",input:{}})
    assert.match([context,...reply.content.map(c=>c.text)].join("\n"),/collect the receipt/)
    assert.equal(git(desk,["rev-parse","HEAD"]),saved)
    const after = await step()
    assert.equal(after,"collect the receipt")
    console.log(`${host} ${process.version} desk_status: ${before} -> ${after}; HEAD matches writer; boot text delivered`)
  })
  test(`${host}: final answer after the shell cutoff cannot hide or repeat a startup warning`, async () => {
    const home = await mkTempRoot("slow-start-")
    const desk = join(home,"desk")
    for (const folder of ["_meta","_archive"]) mkdirSync(join(desk,folder), {recursive:true})
    const copilot = host === "copilot"
    const hooks = JSON.parse(readFileSync(join(plugin,"hooks",copilot?"copilot-hooks.json":"hooks.json"),"utf8")).hooks
    const command = copilot ? hooks.sessionStart[0].bash : hooks.SessionStart[0].hooks[0].command
    const id = "11111111-1111-4111-8111-111111111111"
    const input = JSON.stringify(copilot ? {cwd:desk,sessionId:id,source:"new"} : {cwd:desk,session_id:id,source:"startup",hook_event_name:"SessionStart"})
    const env = {
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: join(home, "state"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), DESK: desk,
      PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: desk, DESK_BOOT_VERSION_CHECK: "0",
    }
    const late = join(home,"late.cjs")
    writeFileSync(late,`if (process.argv[1]?.endsWith("-session-start.cjs")) {
      const cp = require("node:child_process"), fs = require("node:fs");
      const spawn = cp.spawn;
      cp.spawn = (command,args,options) => {
        if (args[1] !== "--deliver") return spawn(command,args,options);
        fs.writeFileSync(args[2].replace(/\\.txt$/, ".start"), JSON.stringify({ at: Date.now() - 5000, pid: null }));
        return {};
      };
      require("node:module").syncBuiltinESMExports();
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (...args) => {
        fs.writeFileSync(process.env.HOME+"/attempted","yes");
        setTimeout(() => write(...args), 16500);
      };
      process.once("exit", () => fs.writeFileSync(process.env.HOME+"/finished","yes"));
    }`)
    const child = spawnSync(copilot?"bash":"sh",["-c",command],{cwd:desk,env:{...env,NODE_OPTIONS:`--require=${late}`},input,encoding:"utf8",timeout:30000})
    assert.equal(child.status,0,child.stderr)
    assert.ok(existsSync(join(home,"attempted")))
    assert.ok(!existsSync(join(home,"finished")))
    assert.doesNotMatch(child.stdout,/out of date/)
    const serve = withStartupBoot({callTool:async () => ({content:[]}),env:copilot?{...env,COPILOT_AGENT_SESSION_ID:id}:env,cwd:desk,stateDir:resolveDeskStateDir({env}),allowInTest:true})
    const request = {name:"desk_status",input:{}}
    const warning = (await serve(request)).content[0].text
    assert.match(warning,/out of date/)
    console.log(`${host}: ${warning}`)
    for (let i=0; i<100 && !existsSync(join(home,"finished")); i++) await pause(200)
    assert.ok(existsSync(join(home,"finished")))
    assert.deepEqual((await serve(request)).content,[])
  })
}

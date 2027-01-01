import fs from "node:fs"
import path from "node:path"
import {spawnSync} from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
const { fixtureModel } = await import(`${process.env.COPY}/tests/desk/mcp/__tests__/search/_model_fixture.js`)
const { loadEmbedder } = await import(`${process.env.MCP}/src/search/embedder.js`)
const weights = "model.safetensors"
for (const mode of ["slow", "corrupt", "range ignored"]) {
  if(process.argv[2] && process.argv[2]!==mode) continue
  if(!process.argv[2]){
    for(let i=0;i<5;i++){
      const child=spawnSync(process.execPath,[import.meta.filename,mode,String(i)],{encoding:"utf8",timeout:10000})
      if(child.status!==0) throw new Error(child.stderr)
      console.log(child.stdout.trim())
      if(child.stdout.includes("loaded; vector norm"))break
    }
    continue
  }
  const { files, model } = fixtureModel()
  const size = files[weights].length
  model.sizes = Object.fromEntries(Object.entries(files).map(([k,v]) => [k,v.length]))
  const stateDir = path.join(process.cwd(), mode)
  const attempts = []
  const i=Number(process.argv[3])
    const stop = new AbortController()
    const fetchImpl = async (url, init) => {
      if (!url.endsWith(weights)) return new Response(files["tokenizer.json"])
      const requested = Number(/bytes=(\d+)/.exec(new Headers(init.headers).get("range"))?.[1] ?? 0)
      const from = mode === "range ignored" ? 0 : requested
      const data = Buffer.from(files[weights])
      if (mode === "corrupt" && i === 0) data[5] ^= 1
      const partial = i < (mode === "slow" ? 3 : 1)
      const bytes = data.subarray(from, partial ? from + Math.floor(size / 4) : size)
      attempts.push([requested, bytes.length])
      const headers = { "content-length": String(size - from) }
      if (from) headers["content-range"] = `bytes ${from}-${size - 1}/${size}`
      const stream = new ReadableStream({ start(controller) {
        controller.enqueue(bytes)
        if (!partial) controller.close()
        else setTimeout(() => {
          stop.abort(new Error("idle stop"))
          controller.error(new Error("stream stopped"))
        }, 120)
      } })
      return new Response(stream, { status: from ? 206 : 200, headers })
    }
    let result
    try {
      const loaded = await loadEmbedder({ model, stateDir, signal: stop.signal, fetch: fetchImpl })
      result = `loaded; vector norm ${Math.hypot(...loaded.embed("garden")).toFixed(2)}`
    } catch (e) { result = e.message.split("\n")[0].slice(0, 180) }
    await sleep(25)
    const filesNow = fs.readdirSync(stateDir, { recursive:true }).filter(x => x.includes(weights))
    const current = filesNow.map(x => [path.extname(x), fs.statSync(path.join(stateDir,x)).size])
    console.log(mode, i+1, "requested & sent bytes", attempts.at(-1), result, "files", current)
}

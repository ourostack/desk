"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

// Large histories are a reason to rotate. Read in chunks, skipping message bodies on the predecessor.
function* rootEvents(id, env, first) {
  if (typeof id !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)) return;
  const home = env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
  const file = path.join(home, "session-state", id, "events.jsonl");
  if (!fs.lstatSync(file).isFile() || !fs.realpathSync(file).startsWith(fs.realpathSync(home) + path.sep)) return;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    const decoder = new StringDecoder();
    const deadline = Date.now() + 3000;
    const relevant = line => /^\{"type":"session\.(?:start|resume|model_change|usage_record)"/u.test(line)
      || (first && /^\{"type":"(?:user|assistant)\.message"/u.test(line));
    let rest = "";
    for (;;) {
      if (Date.now() > deadline) throw Object.assign(new Error("Retry the handoff when the host is less busy. Reading session history timed out."), { code: "successor_history_timeout" });
      const bytes = fs.readSync(fd, buffer);
      const lines = (rest + (bytes ? decoder.write(buffer.subarray(0, bytes)) : decoder.end())).split("\n");
      rest = bytes ? lines.pop() : "";
      // A tool result can span hundreds of chunks. Keep just its type until the newline.
      if (rest.length > 64 && !relevant(rest)) rest = rest.slice(0, 64);
      for (const line of lines) {
        if (!relevant(line)) continue;
        const e = JSON.parse(line);
        if (!e.agentId && !e.data.agentId && !e.data.parentToolCallId) yield e;
      }
      if (!bytes) return;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function sessionSetup(id, env = process.env, read = "latest") {
  let verified = false, selected, setup = null;
  try {
    for (const { type, data } of rootEvents(id, env, read !== "latest")) {
      if (type === "session.start") verified = data.sessionId === id;
      if (!verified || (data.sessionId && data.sessionId !== id)) return null;
      if (type === "user.message") {
        if (read === "kickoff") return succession(data.content);
      } else if (type === "assistant.message") {
        return read === "first" && setup && data.model === setup.model ? setup : null;
      } else if (type === "session.usage_record") {
        const usage = data.usage;
        if (usage.interactionType && usage.interactionType !== "conversation-agent") continue;
        const model = usage.model;
        const reasoning = usage.reasoningEffort ?? selected.reasoning_effort;
        const tier = selected.context_tier;
        setup = concreteModel(model)
          && ["default", "long_context"].includes(tier) && ["none", "low", "medium", "high", "xhigh", "max"].includes(reasoning)
          ? { model, reasoning_effort: reasoning, context_tier: tier } : null;
      } else {
        // The app records the default context as null or "none"; a tier left out entirely proves nothing.
        const tier = "contextTier" in data && (data.contextTier === null || data.contextTier === "none") ? "default" : data.contextTier;
        const next = {
          model: type === "session.model_change" ? data.newModel : data.selectedModel,
          reasoning_effort: data.reasoningEffort,
          context_tier: tier,
        };
        // An interrupted resume preserves predecessor evidence only if both selections agree with root usage.
        if (type !== "session.resume" || read !== "latest" || !setup || !matchesSetup(setup, selected) || !matchesSetup(setup, next)) setup = null;
        selected = next;
      }
    }
    return read === "latest" ? setup : null;
  } catch {
    return null;
  }
}

function concreteModel(model) {
  return typeof model === "string" && /^[a-z0-9][\w.-]*$/iu.test(model) && !/^(auto|unknown)$/iu.test(model);
}

function succession(prompt) {
  if (typeof prompt !== "string") return null;
  // Shepherd puts a line above every message it sends, saying who it is from.
  const [header, next] = prompt.trim().replace(/^\[(?:From|Relayed by) [^\]\n]*\]\r?\n/u, "").split(/\r?\n/u, 2);
  const id = /^Succeeds:[ \t]+(\S+)[ \t]*$/iu.exec(header)?.[1];
  if (!id) return null;
  const override = /^Operator model override:[ \t]+(\S+)[ \t]*$/iu.exec(next)?.[1];
  return { id, override };
}

function expectedSetup({ id, override }, env) {
  if (override && !concreteModel(override)) return null;
  const expected = sessionSetup(id, env);
  if (expected && override) expected.model = override;
  return expected;
}

function matchesSetup(expected, actual) {
  return actual && expected.model === actual.model && expected.reasoning_effort === actual.reasoning_effort && expected.context_tier === actual.context_tier;
}

function firstReplyProblem(session, expected, env) {
  const actual = sessionSetup(session, env, "first");
  if (!actual) return "Hold the handoff until the successor's first root reply has verified model, effort and context usage.";
  if (!matchesSetup(expected, actual)) return `Hold the handoff: the first reply used ${JSON.stringify(actual)}. Verify a replacement on ${JSON.stringify(expected)} before transferring work.`;
  return null;
}

module.exports = { sessionSetup, succession, expectedSetup, matchesSetup, firstReplyProblem };

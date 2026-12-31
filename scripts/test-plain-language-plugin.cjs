#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const rootArg = process.argv.indexOf("--repo-root");
const repoRoot = rootArg >= 0 ? path.resolve(process.argv[rootArg + 1]) : path.resolve(__dirname, "..");
const vendorRoot = path.join(repoRoot, "plugins", "plain-language", "vendor");
const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream-sources.lock.json"), "utf8"));
// The loose-skill catalog is optional; when present it must point at the plugin's skill.
const skillManifestPath = path.join(repoRoot, "manifest.json");
const skillManifest = fs.existsSync(skillManifestPath) ? JSON.parse(fs.readFileSync(skillManifestPath, "utf8")) : null;
const pluginSkill = fs.readFileSync(path.join(repoRoot, "plugins", "plain-language", "skills", "plain-language", "SKILL.md"), "utf8");
const manifests = [
  "plugins/plain-language/plugin.json",
  "plugins/plain-language/.claude-plugin/plugin.json",
].map((file) => JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8")));
const vendorFiles = fs.existsSync(vendorRoot)
  ? fs.readdirSync(vendorRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  : [];

assert.equal(fs.existsSync(path.join(repoRoot, "skills", "plain-language", "SKILL.md")), false);
if (skillManifest !== null) {
  assert.equal(
    skillManifest.skills.find((skill) => skill.name === "plain-language")?.path,
    "plugins/plain-language/skills/plain-language/SKILL.md",
  );
}
assert.equal(vendorFiles.length, 0);
assert.equal(lock.sources.some((source) => source.files.some((file) => file.generatedPath.startsWith("plugins/plain-language/"))), false);
for (const manifest of manifests) {
  assert.equal(manifest.version, "0.2.23");
  assert.match(manifest.description, /first-party output policy/u);
}
// One principle opens the skill; the three habits it explains and what must still be said unasked sit under it.
assert.equal(pluginSkill.match(/^## .+$/mu)?.[0], "## Never answer a question that hasn't been asked");
const unasked = pluginSkill.split("## Never answer a question that hasn't been asked\n", 2)[1]?.split("\n## ", 1)[0] ?? "";
assert.match(unasked, /name the question it answers[\s\S]+decide or act[\s\S]+higher-authority requirement[\s\S]+cut it/u);
assert.match(unasked, /Defensive disclaimers \(prolepsis\)[\s\S]+objection nobody raised[\s\S]+maturity/u);
assert.match(unasked, /Extras[\s\S]+caveats, alternatives and background/u);
assert.match(unasked, /Contrastive negation \(negative parallelism\)[\s\S]+X, not Y[\s\S]+It's not just A, it's B[\s\S]+When nobody told the reader Y, state what something is once/u);
assert.match(unasked, /Say these unasked[\s\S]+concrete warning[\s\S]+safety boundary[\s\S]+concrete blocker[\s\S]+check that failed, was not run or is still open[\s\S]+correction of something the reader was really told[\s\S]+tell two concrete things apart/u);
assert.match(unasked, /carries no copyright or legal notice[\s\S]+never tells a subagent to add one[\s\S]+model yours on them[\s\S]+published book's copyright[\s\S]+licence explicitly requires/u);
assert.match(pluginSkill, /## Serve the reader/u);
assert.match(pluginSkill, /## Make the answer easy to find/u);
assert.match(pluginSkill, /## Translate internal identifiers/u);
assert.match(pluginSkill, /reader-facing name[\s\S]+internal identifier/iu);
assert.match(pluginSkill, /every first mention[\s\S]+reader-facing name/iu);
assert.match(pluginSkill, /identifier is not needed[\s\S]+omit it/iu);
assert.match(pluginSkill, /never make the reader decode[\s\S]+identifier/iu);
assert.match(pluginSkill, /## Report work precisely/u);
const workAttribution = pluginSkill.split("## Attribute work to the person\n", 2)[1]?.split("\n## ", 1)[0] ?? "";
assert.match(workAttribution, /person the ordinary actor/u);
assert.match(workAttribution, /Ownership does not claim manual execution/u);
assert.match(workAttribution, /human-readable messages, documents, reports, reviews, commit prose and handoffs you write or edit/u);
assert.match(workAttribution, /Preserve other people's credit, source provenance and exact quoted or structured records/u);
assert.doesNotMatch(workAttribution, /this is writing guidance, not a reason to rewrite technical documentation wholesale/u);
assert.match(workAttribution, /agent speaks in its own role/u);
assert.match(workAttribution, /reached you through someone else, name who gave it and who passed it on/u);
assert.match(workAttribution, /actual acting identity/u);
assert.match(workAttribution, /say when that identity is unverified/u);
assert.match(workAttribution, /line-by-line reading/u);
assert.match(workAttribution, /sending or publication authority/u);
assert.match(workAttribution, /relays a person's views, feedback or decisions to another person[\s\S]+writes as itself[\s\S]+paraphrase as its own reading/u);
assert.match(workAttribution, /link the source where one exists[\s\S]+send the reader to the person/u);
assert.match(workAttribution, /Never write a relay as if the person wrote it[\s\S]+marked, attributed quotation/u);
assert.match(workAttribution, /use a person's voice only for messages they send themselves or approve for sending in their name/iu);
const understand = pluginSkill.split("## Make the answer easy to understand\n", 2)[1]?.split("\n## ", 1)[0] ?? "";
assert.match(understand, /Spell out chat shorthand such as `wdyt`, `lmk` or `imo`/u);
assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, "plugins/desk/skills/operator-voice-comments/SKILL.md"), "utf8"), /Soften recommendations[^\n]*wdyt/u);
for (const file of ["SKILL.md", "human-voice.md"]) {
  const application = fs.readFileSync(path.join(repoRoot, "plugins/desk/skills/operator-voice-comments", file), "utf8");
  assert.match(application, /plain-language\/SKILL\.md#attribute-work-to-the-person/u);
}
assert.match(pluginSkill, /## Preserve meaning/u);
const firstPrinciples = pluginSkill.split("## Explain from first principles\n", 2)[1]?.split("\n## ", 1)[0] ?? "";
assert.doesNotMatch(firstPrinciples, /A list of pipeline steps describes what happens, not why/u);
assert.match(firstPrinciples, /lead with the fundamental reason[\s\S]+Asked why a site took about 7 minutes/u);
assert.match(firstPrinciples, /everyday mental model[\s\S]+side-by-side tracks[\s\S]+separate tabs[\s\S]+one click deeper[\s\S]+end-of-block citations/u);
assert.match(pluginSkill, /## Check before sending/u);
assert.match(pluginSkill, /The integration test is still running/u);
// Plain Language owns the hard-wrap rule. Agents load it with the skill, so a subagent must load it too.
const voiceAndFormat = pluginSkill.split("## Keep the right voice and format\n", 2)[1]?.split("\n## ", 1)[0] ?? "";
assert.match(voiceAndFormat, /Never hard-wrap authored prose/u);
assert.match(voiceAndFormat, /one physical line/u);
assert.match(voiceAndFormat, /genuine structure/u);
assert.match(voiceAndFormat, /changed in the current task/u);
assert.match(voiceAndFormat, /source-preserved/u);
assert.match(voiceAndFormat, /Let the layout set line width in rendered text[\s\S]+covers the styles you write[\s\S]+never cap text width with a fixed measure[\s\S]+design system the project already follows/u);
assert.doesNotMatch(pluginSkill, /vendor|upstream-sources|conformance/iu);

console.log("plain-language first-party plugin verified.");

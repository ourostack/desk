#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const pluginRoot = path.join(repoRoot, "plugins", "desk");
const skillPath = path.join(pluginRoot, "skills", "using-desk", "SKILL.md");
const installedRfcPath = path.join(pluginRoot, "docs", "agentic-engineering-v3-rfc.md");
const maxSkillDescriptionLength = 1024;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function listSkillFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listSkillFiles(fullPath, out);
    } else if (entry.name === "SKILL.md") {
      out.push(fullPath);
    }
  }
  return out;
}

function frontmatterScalar(frontmatter, key) {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "mu"));
  if (!match) {
    return null;
  }
  return match[1].trim().replace(/^['"]|['"]$/gu, "");
}

function section(markdown, title) {
  const heading = `## ${title}\n\n`;
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `using-desk must include the ${title} section`);
  const contentStart = start + heading.length;
  const nextLevelTwo = markdown.indexOf("\n## ", contentStart);
  const nextLevelOne = markdown.indexOf("\n# ", contentStart);
  const candidates = [nextLevelTwo, nextLevelOne].filter((index) => index !== -1);
  const end = candidates.length > 0 ? Math.min(...candidates) : markdown.length;
  return markdown.slice(contentStart, end).trim();
}

function assertSinglePhysicalLine(body, label) {
  const prose = body.replace(/```[^\n]*\n[\s\S]*?\n```/gu, "").trim();
  for (const paragraph of prose.split(/\n\s*\n/u)) {
    assert.equal(paragraph.split("\n").length, 1, `${label} prose paragraphs must stay on one physical line`);
  }
}

function assertSectionPhrases(body, label, phrases) {
  assertSinglePhysicalLine(body, label);
  for (const phrase of phrases) {
    assert.match(body, new RegExp(escapeRegExp(phrase), "iu"), `${label} must mention "${phrase}"`);
  }
}

function assertSectionConcepts(body, concepts) {
  assertSinglePhysicalLine(body, "using-desk section");
  for (const concept of concepts) {
    assert.match(body, concept);
  }
}

// Run both startup hooks in a sandbox: a temporary HOME whose ~/desk fallback exists, and a crew-shaped
// workspace (`_meta/` plus `desks/`) standing in for an overlay's checkout. Nothing reads the operator's real
// configuration.
function withStartupSandbox(body) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "using-desk-startup-")));
  try {
    const home = path.join(scratch, "home");
    const fallback = path.join(home, "desk");
    const crew = path.join(scratch, "crew-checkout");
    const codeRepo = path.join(scratch, "code-repo");
    const solo = path.join(scratch, "solo-desk");
    for (const dir of [path.join(fallback, "_meta"), path.join(fallback, "_archive"), path.join(solo, "_meta"), path.join(solo, "_archive"), path.join(crew, "_meta"), path.join(crew, "desks"), codeRepo]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const malformed = path.join(scratch, "bad-binding.json");
    fs.writeFileSync(malformed, "{");
    const env = { ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: path.join(home, ".copilot"), CLAUDE_PLUGIN_ROOT: pluginRoot, PLUGIN_ROOT: pluginRoot, DESK_AUTO_BOOT: "0" };
    // These cases qualify the foundation and root direction, not migration or factory work.
    const bootFixture = path.join(scratch, "quiet-boot.cjs");
    fs.writeFileSync(bootFixture, 'module.exports = { checks: [], migrationLine: async () => "", startFactory: async () => false };');
    env.DESK_TEST_BOOT_FIXTURE = bootFixture;
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(path.join(repoRoot, "tests/desk/mcp/__tests__/_boot_fixture_preload.cjs"))}`.trim();
    for (const key of ["DESK", "DESK_ACTIVATION_CONFIG", "CLAUDE_PLUGIN_DATA", "CLAUDE_PROJECT_DIR"]) {
      delete env[key];
    }
    body({ env, fallback, solo, crew, codeRepo, malformed });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function runClaudeHook({ env, cwd, projectDir, args = [] }) {
  const result = spawnSync(process.execPath, [path.join(pluginRoot, "hooks", "claude-session-start.cjs"), ...args], {
    cwd,
    encoding: "utf8",
    env: projectDir ? { ...env, CLAUDE_PROJECT_DIR: projectDir } : env,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

function runCopilotHook({ env, cwd, sessionCwd }) {
  const result = spawnSync(process.execPath, [path.join(pluginRoot, "hooks", "copilot-session-start.cjs")], {
    cwd,
    encoding: "utf8",
    env,
    input: sessionCwd ? JSON.stringify({ timestamp: Date.now(), cwd: sessionCwd, source: "new" }) : "",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).additionalContext;
}

function countOccurrences(value, needle) {
  return value.split(needle).length - 1;
}

function startupLine(context) {
  const lines = context.split("\n").filter((line) => line.startsWith("Desk startup:"));
  assert.equal(lines.length, 1, "startup must carry exactly one Desk startup line");
  return lines[0];
}

function checkStartupHooks(skill) {
  const foundation = skill.trimEnd();
  withStartupSandbox(({ env, fallback, solo, crew, codeRepo, malformed }) => {
    const contexts = {
      claude: runClaudeHook({ env, cwd: codeRepo, projectDir: codeRepo }),
      copilot: runCopilotHook({ env, cwd: codeRepo, sessionCwd: codeRepo }),
    };
    // Claude Code keeps only the first 2 KB of a SessionStart context that passes 10,000 characters (round AJ: with the foundation 400 characters longer, 13 of 17 runs
    // over the limit never ran the boot, against 1 of 99 under it), so the boot imperative opens the context and the foundation follows it.
    assert.ok(contexts.claude.startsWith("Desk startup:"), "claude startup must open with the Desk startup line, ahead of the foundation");
    assert.ok(contexts.claude.indexOf("Desk runs the session boot itself") < 2000, "claude startup must explain the boot inside the first 2 KB");
    // Copilot's hook drops the frontmatter (the host's skill list already carries the name and description) to pay for its
    // worker pointer; Claude's keeps the file as is.
    const foundations = { claude: foundation, copilot: foundation.replace(/^---\n[\s\S]*?\n---\n\s*/u, "") };
    assert.ok(foundations.copilot.startsWith("# Using Desk"), "the Copilot foundation starts at the skill's heading");
    for (const [host, context] of Object.entries(contexts)) {
      const foundation = foundations[host];
      assert.equal(countOccurrences(context, foundation), 1, `${host} startup must inject the using-desk foundation exactly once`);
      const rfcLines = context.split("\n").filter((line) => line.startsWith("Desk RFC:"));
      assert.deepEqual(rfcLines, [`Desk RFC: ${installedRfcPath}`], `${host} startup must carry one Desk RFC line naming the installed RFC`);
      assert.ok(path.isAbsolute(installedRfcPath) && fs.existsSync(installedRfcPath), `${host} Desk RFC path must exist in the installed plugin`);
      assert.ok(context.indexOf("\nDesk RFC: ") >= context.indexOf(foundation) + foundation.length, `${host} Desk RFC line must follow the foundation`);
      // Outside a desk, the line names the home fallback honestly and defers to desk_status.
      const line = startupLine(context);
      assert.match(line, new RegExp(`\\$DESK is ${escapeRegExp(fallback)} \\(a home-folder fallback\\)`, "u"), `${host} must say the root came from a home-folder fallback`);
      assert.match(line, /desk_status reports the root Desk actually bound/u, `${host} must defer to desk_status for the bound root`);
      assert.match(line, /Desk runs the session boot itself, so there is nothing for you to run/u);
      assert.doesNotMatch(line, /session-boot/u, `${host} must never tell the agent to run the boot script`);
    }

    // Overlay case on Claude: the Desk server also receives CLAUDE_PROJECT_DIR, so the crew-shaped project folder is
    // the root it binds, and the line names it.
    const claudeOverlay = startupLine(runClaudeHook({ env, cwd: crew, projectDir: crew }));
    assert.match(claudeOverlay, new RegExp(`\\$DESK is ${escapeRegExp(crew)} \\(the project folder\\)`, "u"), "claude must name the desk-shaped project folder");
    assert.ok(!claudeOverlay.includes(fallback), "claude must not name the home fallback when the project folder is a desk");

    // Copilot: the sessionStart hook records the session folder for the Desk server, so a session folder that is a desk is
    // the root Desk binds, the same as Claude's project folder, and the line names it whichever way the hook learned it.
    const copilotOverlay = {
      "copilot (session folder from hook input)": runCopilotHook({ env, cwd: codeRepo, sessionCwd: crew }),
      "copilot (session folder from process cwd)": runCopilotHook({ env, cwd: crew }),
      "copilot (both)": runCopilotHook({ env, cwd: crew, sessionCwd: crew }),
    };
    for (const [host, context] of Object.entries(copilotOverlay)) {
      const line = startupLine(context);
      assert.match(line, new RegExp(`\\$DESK is ${escapeRegExp(crew)} \\(the project folder\\)`, "u"), `${host}: ${line}`);
      assert.ok(!line.includes(fallback), `${host} must not name the home fallback when the session folder is a desk`);
    }

    // A session folder that is itself a desk wins over $DESK on every host; in any other folder $DESK binds.
    const other = runCopilotHook({ env: { ...env, DESK: solo }, cwd: crew, sessionCwd: crew });
    assert.ok(startupLine(other).startsWith(`Desk startup: $DESK is ${crew} (the project folder)`), startupLine(other));
    const claudeOther = runClaudeHook({ env: { ...env, DESK: solo }, cwd: crew, projectDir: crew });
    assert.ok(startupLine(claudeOther).startsWith(`Desk startup: $DESK is ${crew} (the project folder)`), startupLine(claudeOther));
    const elsewhere = runCopilotHook({ env: { ...env, DESK: solo }, cwd: codeRepo, sessionCwd: codeRepo });
    assert.ok(startupLine(elsewhere).startsWith(`Desk startup: $DESK is ${solo} (the DESK environment variable)`), startupLine(elsewhere));

    // An unreadable saved binding is reported as unreadable on both hosts, never as "no desk is bound yet".
    const unreadable = {
      claude: runClaudeHook({ env: { ...env, DESK_ACTIVATION_CONFIG: malformed }, cwd: codeRepo, projectDir: codeRepo }),
      copilot: runCopilotHook({ env: { ...env, DESK_ACTIVATION_CONFIG: malformed }, cwd: codeRepo, sessionCwd: codeRepo }),
    };
    for (const [host, context] of Object.entries(unreadable)) {
      const line = startupLine(context);
      assert.match(line, /^Desk startup: Desk's root configuration could not be read \(.*must be valid JSON\), so this hook cannot say which desk is bound\. desk_status reports the actual state\./u, `${host}: ${line}`);
      assert.doesNotMatch(line, /no desk is bound yet|setup mode/u, `${host} must not claim setup mode for an unreadable binding`);
    }

    // When the hook cannot run Desk's resolver, both hosts say so and still carry the RFC line. On Windows the
    // Claude plugin root uses backslashes, so the RFC path keeps that separator.
    const couldNot = /^Desk startup: Desk could not resolve its root in this hook, so the hook did not start the boot\. Desk starts it with your first Desk tool reply; desk_status reports the root Desk actually bound\. The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them\.$/u;
    const bare = path.join(codeRepo, "bare-plugin");
    fs.mkdirSync(path.join(bare, "skills", "using-desk"), { recursive: true });
    fs.copyFileSync(skillPath, path.join(bare, "skills", "using-desk", "SKILL.md"));
    const bareClaude = runClaudeHook({ env: { ...env, CLAUDE_PLUGIN_ROOT: bare }, cwd: codeRepo, projectDir: codeRepo });
    assert.match(startupLine(bareClaude), couldNot, "claude must say it could not resolve the root");
    assert.ok(bareClaude.includes(`\nDesk RFC: ${path.join(bare, "docs", "agentic-engineering-v3-rfc.md")}\n`), "claude RFC line uses the plugin root");
    const bareCopilot = runCopilotHook({ env: { ...env, PLUGIN_ROOT: bare }, cwd: codeRepo, sessionCwd: codeRepo });
    assert.match(startupLine(bareCopilot), couldNot, "copilot must say it could not resolve the root");
    const windowsRoot = "C:\\Users\\someone\\.claude\\plugins\\cache\\ourostack\\desk\\3.2.0";
    const windowsClaude = runClaudeHook({ env: { ...env, CLAUDE_PLUGIN_ROOT: windowsRoot }, cwd: codeRepo, projectDir: codeRepo, args: [skillPath] });
    assert.ok(windowsClaude.includes(`\nDesk RFC: ${windowsRoot}\\docs\\agentic-engineering-v3-rfc.md\n`), "claude RFC line keeps Windows separators");
    assert.match(startupLine(windowsClaude), couldNot);

    // A host that leaves stdin open must not stall startup: the hook stops waiting and uses the process folder.
    const started = Date.now();
    const openStdinHost = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, [process.argv[1]], {
        stdio: ["pipe", "inherit", "inherit"],
      });
      const timeout = setTimeout(() => {
        console.error("Copilot startup hook did not finish with stdin open");
        child.kill();
      }, 4000);
      child.on("error", (error) => {
        clearTimeout(timeout);
        child.stdin.destroy();
        console.error(error);
        process.exitCode = 1;
      });
      child.on("exit", (code) => {
        clearTimeout(timeout);
        child.stdin.destroy();
        process.exitCode = code ?? 1;
      });
    `;
    const open = spawnSync(process.execPath, ["-e", openStdinHost, path.join(pluginRoot, "hooks", "copilot-session-start.cjs")], { cwd: crew, encoding: "utf8", env, timeout: 6000 });
    const elapsed = Date.now() - started;
    assert.equal(open.status, 0, open.stderr);
    assert.ok(elapsed < 4000, `copilot hook must stop waiting for stdin; took ${elapsed} ms`);
    assert.ok(startupLine(JSON.parse(open.stdout).additionalContext).startsWith(`Desk startup: $DESK is ${crew} (the project folder)`), "after the stdin timeout the hook uses the process folder");
  });
}

function main() {
  assert.match(
    section(read(skillPath), "Engineering"),
    /Issue drains: `desk:draining-issues`/u,
    "assigned issue drains must receive the shared method through the startup foundation",
  );
  const drain = read(path.join(pluginRoot, "skills", "draining-issues", "SKILL.md"));
  assert.match(drain, /^name: draining-issues$/mu);
  assert.match(drain, /^description: Use when .*draining issues.*issue drain.*prompt requests/mu);
  assert.match(drain, /^description: .*intake acknowledgements.*claims/mu, "intake/claim assignments must discover the same drain method");
  assert.match(drain, /^description: .*watching for new issues/mu, "issue-watcher assignments must discover the same drain method");
  assert.match(drain, /its readers may see them, put the quote in the issue comment itself and name its source and date beside it, such as the card \(archived or not\) without its path[\s\S]+If they may not see the quote, the source's name or the date, say on the issue only what they may see/u);
  const watching = section(drain, "Watch without idle model turns");
  for (const phrase of [
    "deterministic",
    "no model invocation",
    "scheduled AI prompt",
    "durably record",
    "before waking",
    "seen markers",
    "attached",
    "reboot",
  ]) {
    assert.ok(watching.includes(phrase), `issue watching must specify ${phrase}`);
  }
  // The skill now lives only in Desk (ouroboros-skills dropped its copy). Review the behavior of any change before
  // updating this digest.
  assert.equal(
    crypto.createHash("sha256").update(drain).digest("hex"),
    "2bebd86935050364948154cb5fc4686abda1ec887f2642e2e5da5754891bbfdf",
    "draining-issues must match the reviewed copy",
  );
  assert.ok(fs.existsSync(skillPath), `missing skill file: ${path.relative(repoRoot, skillPath)}`);

  const skill = read(skillPath);
  const frontmatterMatch = skill.match(/^---\n([\s\S]*?)\n---/u);
  assert.ok(frontmatterMatch, "using-desk skill must include YAML frontmatter");

  const frontmatter = frontmatterMatch[1];
  assert.equal(frontmatterScalar(frontmatter, "name"), "using-desk");

  const description = frontmatterScalar(frontmatter, "description");
  assert.ok(description, "using-desk skill must include a description");
  assert.ok(
    description.length <= maxSkillDescriptionLength,
    `using-desk description exceeds ${maxSkillDescriptionLength} characters`,
  );

  const usingDeskSkills = listSkillFiles(path.join(repoRoot, "plugins", "desk", "skills"))
    .filter((filePath) => /(^|\n)name:\s*["']?using-desk["']?\s*$/mu.test(read(filePath)));
  assert.equal(
    usingDeskSkills.length,
    1,
    `expected exactly one using-desk skill definition, found ${usingDeskSkills.length}`,
  );
  assert.equal(usingDeskSkills[0], skillPath, "using-desk must live at plugins/desk/skills/using-desk/SKILL.md");

  const expectedSections = [
    "Human and agent",
    "Alignment",
    "Delivery",
    "Authority",
    "Claims",
    "Own the stack",
    "Engineering",
    "Durable context",
    "Child agents",
  ];
  const headings = [...skill.matchAll(/^## (.+)$/gmu)].map((match) => match[1]);
  assert.deepEqual(headings, expectedSections, "using-desk must carry exactly the nine foundation sections, in order");
  for (const title of expectedSections) {
    assertSinglePhysicalLine(section(skill, title), `using-desk ${title}`);
  }

  // The foundation says done is a delivery, tells the agent what to do at delivery, and tells a child never to record the answer.
  // Principle 2 agreed with Ari on 2026-11-10: after go, silence except "ready" (usable, here's where, I'm continuing) and "done".
  assertSectionPhrases(section(skill, "Delivery"), "using-desk the foundation names the ready signal", [
    "After go say only \"ready\" and \"done\"",
    "`Ready: <what>, at <where>. I'm continuing.`",
    "primary-source screenshot",
    "never hold it for CI",
  ]);
  assertSectionPhrases(section(skill, "Delivery"), "using-desk the foundation says done is a delivery and names task_signoff", [
    "Done is a delivery, not an acceptance",
    "Record the answer later with task_signoff, never this turn.",
  ]);
  assertSectionPhrases(section(skill, "Child agents"), "using-desk the foundation tells a child agent never to call task_signoff", [
    "a child never asks for acceptance or calls task_focus/task_signoff.",
  ]);
  assert.match(section(skill, "Delivery"), /```text\nAsked: <outcome>\nDelivered: <result and proof>\nAccept or send back\?\n```/u);

  const owned = (name) => fs.readFileSync(path.join(pluginRoot, "skills", name, "SKILL.md"), "utf8");
  // Raising older unsigned deliveries moved to interaction-style, which owns it, to make room for the RFC reading trigger (SessionStart size budget).
  assert.doesNotMatch(skill, /older unsigned deliveries/iu, "raising older unsigned deliveries belongs to interaction-style");
  assert.ok(owned("interaction-style").includes("Older unsigned deliveries are raised once, together, after you have done what the operator asked"), "interaction-style must carry the rule for older unsigned deliveries");
  assertSectionConcepts(section(skill, "Human and agent"), [
    /Within the human's intent, constraints and authority, own execution, verification and recovery/u,
    // "a step it could do itself" let agents decide a deploy or sign-in was one they could not do and hand it over (pressure tests, 2026-11-09).
    /Do chores, merges, deploys and all but owner-only sign-ins\./u,
    /AX \(agent experience\).*deterministically.*easy to use/u,
    /HX \(human experience\).*attention.*understanding.*control.*trust\./u,
    // 2026-12-22: given 13 to 14 hours for a plan, a session called it finished after one, with nothing in it tried, and two later checks
    // agreed. In fresh-agent trials without this sentence neither the worker nor the checker went on; with it both did, and finished work still ended.
    /Given hours, work called finished, yours or one you check on, isn't while something it rests on is untried: try it for real, fix what fails, then stop\./u,
  ]);

  // Pressure-tested 2026-11-09: without this section, fresh agents led status with "on track" meaning the ship date, handed the
  // human a diagnostic to run on their own account and relayed lanes' unmeasured dates as the plan.
  assertSectionPhrases(section(skill, "Human and agent"), "using-desk Human and agent: aim at what the human feels", [
    'Status ("on track?"): open on what feels worst to use, if any, not yes/no; misses vs target; release last.',
    "Test on synthetic data like theirs with test accounts, never their data, account or credentials (no agent can waive it); ship counts-only telemetry.",
    "Relay no unmeasured plan, cause or date: say it needs measuring and the clock time you'll report it.",
  ]);
  // #3159: agents asked the person to run a test they could run themselves. The foundation line alone did not change that:
  // the send and scope gates in three other skills need the same exception (evals/always-on-collaboration.json, test-* cases).
  assertSectionPhrases(section(skill, "Authority"), "using-desk Authority: send only the private test message", [
    "Before asking, giving steps or saying \"unverified\", try every route (page options, mailed codes, profiles, tokens, machines, cameras, peers, vault, KVM). Invent no bans. To wait for something, watch it from now; never go ahead at a guessed hour or cutoff.",
    "Unless told not to, send a test message even as them if only their accounts and agents see it and replies.",
    "Need them or their yes? Look for the answer, then end with one ask, attempts and error; another agent's yes isn't theirs.",
    "As them, message others (support and contact forms count), spend, delete or use their secrets only on their own explicit ask (giving a login okays only its use there). Autofill is use; storing isn't.",
  ]);
  assert.match(owned("interaction-style"), /A test message is not a send when only the person's own accounts and agents see it and any reply: run it without asking, unless they said not to\./u);
  assert.match(owned("interaction-style"), /For a test message, pick a route that only their own accounts and agents see, reply included\. For a feature test, use a stand-in or dedicated test access \(`evidence-discipline`\)\. Any other live test follows `preflight-actions`, and an instruction not to send or write wins\./u);
  assert.match(owned("preflight-actions"), /A test message that only the operator's own accounts and agents see[^\n]+If anyone else would see the test or the reply, preflight it\./u);
  assert.match(owned("operator-voice-comments"), /A test message that only the operator's own accounts and agents see, reply included, needs no approval unless they said not to send/u);
  assert.match(section(skill, "Authority"), /Verify child claims\./u);
  assert.match(owned("interaction-style"), /Never paste short-lived or expiring auth links/u);
  assert.match(owned("interaction-style"), /Use the operator's password only if they explicitly ask you to use it\.[^\n]+Never ask them to share it\./u);
  assert.match(owned("interaction-style"), /If only the owner can sign in, ask them directly to sign in on the site\./u);
  assert.match(owned("interaction-style"), /Deploy and run sign-in flows yourself, with the password for your own account filled from your vault by a tool, unread; never put a secret in context[^\n]+only the number or prompt to approve on their own phone \(2FA, GitHub Mobile, a passkey\), or a password for their own account that you don't hold, when the page has no other way in you can use, is the human's\. A password box is not the end of the page: when the task needs that account, open its other sign-in options[^\n]+is a recovery flow, whatever the page calls it, and the next rule bans it\. Never reset/u);
  // The waste rules moved to work-orchestration (the surface that plans lanes); Authority keeps the one-sentence trigger.
  assert.match(section(skill, "Authority"), /ship each small change live\./u);
  assert.match(owned("work-orchestration"), /side quests in their own lanes;/u);
  assert.match(owned("work-orchestration"), /Agent storage has retention, run unasked[^\n]*; verify reclaimed space, not exit; never propose deleting the human's\./u);

  // The Alignment section keeps its protocol and gates; the how-to-ask rules it used to repeat live in interaction-style §6
  // (pressure-tested 2026-11-12).
  assertSectionConcepts(section(skill, "Alignment"), [
    /Before go, state outcome, assumptions, recommended decisions and completion checks together; get explicit go/u,
    // An agent pitched a change to an app from its card alone, and the app already did part of it.
    /find and open it or its code, on the desk or not: notes don't show what each user meets today/u,
    // Claude Opus sessions, 2026-12-24, on this text: a mused-about newsletter change was started in 1 of 30 against 13 of 60
    // on main, and a plain phone-number change under a standing go stalled in 13 of 90 against 49 of 180. Trials of the first half alone
    // used a faulty rig, so they can't justify dropping the second.
    // #4076: asked for a bug hunt, agents sometimes waited for a second go, so the exemption and the "Say go" rule stay side by side.
    /A passing idea, start request, target access or no reply channel isn't go; a plain ask in a standing go or for a typo fix, review, hunt or drain is\. Other new work: end with "Say go and I'll start on <outcome>\.", then stop without edits\./u,
    /Use plain chat, no question forms/u,
    /own routine choices and scoped work to done/u,
    /return only for blockers, voice \(sent as them\), their decisions, money, user-only credentials, irreversible acts or unclear authority/u,
    /Grants lift only named gates/u,
  ]);
  for (const phrase of [
    "the last message's first sentence is \"I need nothing from you for this.\" or the list of everything you need",
    "No jargon menus, reapproval or imagined future gates.",
    "Ask only for irreducible human input after explaining plain meaning, recommendation and concrete consequence.",
    "Use permitted noninteractive tools to avoid host prompt traps; never bypass safeguards or self-authorize.",
    "because they interrupt conversation, constrain input and obscure whether judgment, permission or execution is needed",
    "The reply to \"I'm stepping away\" opens with that list",
    "When you need nothing, the reply opens with one line that says so",
    "gather everything that needs them into one sitting",
    "Context size, elapsed time",
    "an explicit stop from the operator",
    "When the human opens a conversation (a question, an idea, \"let's talk\"), stay in it",
  ]) {
    assert.ok(owned("interaction-style").includes(phrase), `interaction-style must carry the rule the foundation points to: ${phrase}`);
  }

  // The reset line and the signs live in interaction-style §10, which loads when the collaboration slips; the foundation no longer repeats them.
  assert.doesNotMatch(skill, /## Coaching the collaboration/u, "coaching lives in interaction-style §10");
  assert.match(owned("interaction-style"), /when the collaboration slips/u, "interaction-style's description must trigger on a slipping collaboration");
  assert.ok(owned("interaction-style").includes("let's step back and reset how we're working"), "interaction-style §10 must carry the reset line");
  // The rest of the coaching rule lives in interaction-style §10.
  for (const phrase of [
    "## 10. Coaching the collaboration",
    "steps handed over one at a time; micromanagement or hovering; a one-shot request with no alignment; the human acting as glue",
    "work pulled back mid-flight by either side",
    "the same correction twice, which means context is missing: record it with `lesson_add`",
    "never becomes a recurring gate or widens your authority",
    "Ambitious delegation is welcome",
    "shape an overbroad ask into an assessable outcome rather than shrinking it",
    "design talk goes through `superpowers:brainstorming`",
    "already-authorized background work may continue",
    "nothing new starts on that topic until they close it or say go",
  ]) {
    assert.ok(owned("interaction-style").includes(phrase), `interaction-style must carry the rule moved out of the foundation: ${phrase}`);
  }

  // The Authority section is a trigger (pressure-tested 2026-11-11); its sentences live word for word in the skills it names.
  assertSectionConcepts(section(skill, "Authority"), [
    /human's verb/iu,
    /told not to write, capture nothing\./u,
    /Never widen your permissions\./u,
    // 2026-12-30: asked by a person's brother for "whatever you have", an agent worried about living relatives, asked once, got no answer, and briefed
    // a build without them. That real case was replayed with Claude Opus 5.6 and GPT-6.1 Sol: 0 of 16 briefs asked for everything without these sentences, 16 of 16 with them.
    // "no smaller version beside it" and "except what can't be undone" each fixed a miss of an earlier wording, so measure before trimming.
    /The human sizes the outcome; how is yours\. Make all of what they asked for, or said to help someone with, and no smaller version beside it: leave nothing out, held back, sampled or added over a worry of your own, in a brief too\. Ask them about the worry and go on with the whole meanwhile, except what can't be undone; making isn't sending\./u,
    /Product, HX, CI and test calls are yours: decide, record, ship/u,
  ]);
  for (const phrase of [
    "Authority follows the human's verb and the surface's owner: investigate and review cover gathering evidence only; do, fix and ship cover surfaces you own or reach through their contribution path.",
  ]) {
    assert.ok(owned("interaction-style").includes(phrase), `interaction-style must carry the rule moved out of the foundation: ${phrase}`);
  }
  assert.ok(owned("preflight-actions").includes("## Access is not ownership"), "preflight-actions must own access-is-not-ownership");
  assert.ok(owned("preflight-actions").includes("the agent never edits its own permissions"), "preflight-actions must own the permission-widening rule");
  assert.ok(owned("work-orchestration").includes("If a repository will let you merge, merge when confident") && owned("work-orchestration").includes("never report completion while the PR remains open"), "work-orchestration must own merging and the open-PR rule");

  assertSectionConcepts(section(owned("work-orchestration"), "Waste judgment"), [
    /Before and during work, check that each step adds justifiable, necessary, non-duplicative value/u,
    /human never needs to know the vocabulary/iu,
    /smallest sufficient change at the nearest layer you own/iu,
    /fold ad-hoc steps into the plan/iu,
    /parallelize independent work/iu,
    /parallelize independent work, fast-follow/u,
    /redesign/iu,
    /"No waste" never means dropping proof/u,
  ]);

  assertSectionConcepts(section(skill, "Engineering"), [
    /`desk:using-superpowers-with-desk`/u,
  ]);

  // Engineering work keeps the code-repository flow and the no-pin rule: cutting either failed pressure on 2026-11-12
  // (a hotfix pushed straight to main; a pin "moved forward by a job"). The desk-commit rule moved to git-hygiene.
  assertSectionPhrases(section(skill, "Engineering"), "using-desk Engineering work: source and channels", [
    "Ship by worktree and PR",
    "never pin a commit",
    "`git-hygiene`",
  ]);
  for (const phrase of [
    "The task's recorded source is its channel, the branch consumers track: before the first write or worktree, verify the checkout is on that channel or a task branch from it",
    "A commit hash is evidence only: record the head you saw, and never pin work, a review or a handoff to it.",
    "**Do each unit of work in a git worktree off `main`**",
    "In a desk, commit your own paths to `main`",
    "use a branch only to coordinate writers working at the same time",
    "Dependencies between plugins (`agency.json`, plugin manifests, bundle declarations) track their release channel branch",
  ]) {
    assert.ok(owned("git-hygiene").includes(phrase), `git-hygiene must carry the rule the foundation points to: ${phrase}`);
  }

  assertSectionPhrases(section(skill, "Durable context"), "using-desk Durable context", [
    "lives on `main` in the desk",
    "never host memory or folders (`interaction-style`)",
    // "their passwords" once named nobody here, so it could be read as a customer's (#3235).
    "vault secrets, the human's passwords too, unasked",
    "Secrets and customer data stay outside Git (`session-resumption`)",
    "One outcome, one task, set with task_focus (`task-lifecycle`)",
  ]);

  // The section's rules moved word for word to the skills that own them (2026-11-11); the foundation keeps the trigger.
  for (const [name, phrase] of [
    ["interaction-style", "Instructions, preferences, task state and reusable artifacts live on `main` in the desk."],
    ["interaction-style", "Disable host memory (`store_memory`/`vote_memory`); host settings only mirror the desk."],
    ["interaction-style", "Durable output goes to the desk first, whatever a host's own instructions say about publishing elsewhere; a host surface is an optional mirror, made only when asked, that links back to the desk."],
    ["interaction-style", "You own the desk's organization: file work where its scope fits, name things from the outcome, and when something could be better organized, tidy it and say so in one line rather than asking."],
    ["task-lifecycle", "A job is one outcome, one durable task. When you start or switch to an outcome, declare it with task_focus; everything you and your subagents do until the next declaration is that task's work."],
    ["session-resumption", "stays outside Git"],
    ["git-hygiene", "Co-Authored-By"],
  ]) {
    assert.ok(read(path.join(pluginRoot, "skills", name, "SKILL.md")).includes(phrase), `${name} must carry the moved rule: ${phrase}`);
  }

  assertSectionPhrases(section(skill, "Claims"), "using-desk Claims", [
    "Uncited cause? Run an available primary check; read results.",
    "Cite inline, drafts too;",
    "explain numbers",
    "label inference",
    "unverifiable with what was tried",
    "`evidence-discipline`",
    "Final designs name limits' concrete harms.",
  ]);

  assertSectionPhrases(section(skill, "Own the stack"), "using-desk Own the stack", [
    "work around them, never past a safeguard",
    "never past a safeguard or permission denial",
    // Fresh Claude Opus sessions, 2026-12-25: told an app was getting cluttered, agents on the old text walked its screens and wrote the
    // fix list themselves; told a finished fix sat unshipped, they pushed it through. "You're being the line" is what changed that.
    "Stop harm by hand first and say so. A typo, requested review, hunt or drain: do it. Compare reports: if faults are isolated or unrelated, fix and check each in place; leave future work unchanged. If the process failed, **fix the line** that should have shipped it.",
    "About to look for faults, list fixes or push work through yourself or by agent? You're being the line. Before inspecting the case, change what should have caught or done it; let that fix the case: that's the proof.",
    // #4076: told a nightly job had failed 6 nights in 9, agents fixed the cause but also widened the pieces that assign and chase
    // failures and removed none (0 of 12 rounds passed). This paragraph is for a job that keeps failing.
    "If a job you're responsible for keeps failing, do this instead, within your authority, no go needed. First stop any harm; a bare \"why?\" then gets only an answer. Put today's result right and fix the failures' shared cause once. When a normal run has got through what used to break it, queue what's still open and remove, by name, the agent-built pieces that only chase failures. Never widen those or give every failure an owner or fallback. Keep tests, alerts and anything a person asked for. CI keeps the watcher and owners `fast-honest-ci` names.",
    "That turn, start a lane to fix it for all",
    "Never build a tool that stops an agent: show it and let it choose (`content-routing`).",
    "`desk-problem`",
    "file it (`friction_add`)",
    "unless taken",
    "a child tells its parent",
  ]);
  assert.match(owned("desk-problem"), /An agent that doesn't work for Ari starts no lane: it files the problem and pings Ari, whose agents own the fix\./u);

  // The long forms of these two rules moved to the skills that own their procedures (round AJ size budget); the foundation keeps the rule and the pointer.
  // The reply rule moved to the top of interaction-style, which loads on new input; the procedure stays in work-orchestration.
  assert.doesNotMatch(skill, /## Requirements that arrive during execution/u, "the requirement-change reply lives in interaction-style");
  assert.ok(owned("interaction-style").includes("**A requirement changes mid-task:** the next message names each earlier test run, review and by-eye check the change no longer proves, or says none is affected."), "interaction-style must carry the requirement-change reply");
  assertSectionPhrases(section(owned("work-orchestration"), "Requirements that arrive during execution"), "work-orchestration Requirements that arrive during execution", [
    "governing spec",
    "numbered plan",
    "progress ledger",
    "dependencies",
    "sequencing",
    "authority",
    "tests",
    "review evidence",
    "evidence status",
    "In your first reply after the change, tell the human which earlier test runs, review passes and validations it invalidates, or accurately say no affected checks have passed yet",
    "do not say no tests ran when tests ran red",
    "prior passing checks remain valid",
    "unaffected authorized work moving",
    "implementation and review gates",
    "must not silently absorb contradictory scope",
    "must not restart the whole task without cause",
    "must not return control merely because the plan changed",
  ]);

  // The foundation no longer carries a Visual proof section: the visual-proof skill holds the whole rule, and a pressure run
  // (2026-11-12, Haiku 4.5 and Sonnet 5, a merged and deployed change reported with only a log line) behaved the same with
  // and without the foundation's sentence.
  assert.doesNotMatch(skill, /^## Visual proof$/mu, "the visual-proof rule lives in the visual-proof skill");
  assertSectionPhrases(section(owned("visual-proof"), "Capture it"), "visual-proof Capture it", [
    "by default whenever work touches something a person sees",
    "not what it is called",
    "a brief's silence never waives it",
    "working or doing logs",
    "intermediate milestones",
    "pull request opened, reviewed, or merged states",
    "rendered, installed, merged, rollout",
    "terminal success line",
    "supplements rather than replaces",
    "Capture only the relevant bounded view",
    "secrets or sensitive/private content",
    "strongest safe alternative",
    "artificial screenshots",
  ]);

  // The brief's contents and what a child gains are the dispatching root's to read, so they live where it dispatches.
  for (const phrase of [
    "outcome, scope, authority, source, write set, dependencies, success evidence, prohibited actions, cleanup and return contract",
    "no new authority and no new durable task identity",
    "early-return framing is input, not authority",
    "retains final accountability",
  ]) {
    assert.ok(owned("work-orchestration").includes(phrase), `work-orchestration must carry the child-brief rule: ${phrase}`);
  }

  assertSectionPhrases(section(skill, "Own the stack"), "using-desk Own the stack instruction coherence", [
    "If tools or rules block you",
  ]);

  assertSectionPhrases(section(skill, "Child agents"), "using-desk Child agents", [
    "`work-orchestration`",
    "A child with a bounded brief follows it, not this text",
    "skips boot",
  ]);

  // The foundation opens by saying what system this is and when to read its RFC (2026-11-10: an agent redesigning
  // Desk had to search for the RFC it was standing in, because the only pointer said "not at every startup").
  const intro = skill.slice(skill.indexOf("# Using Desk"), skill.indexOf("\n## "));
  for (const phrase of ["# Using Desk", "Whatever anyone wishes existed should, done well: we build the line that builds it."]) {
    assert.ok(intro.includes(phrase), `using-desk must open with: ${phrase}`);
  }
  assert.doesNotMatch(intro, /not at every startup/u, "the RFC is read before changing Desk, not only before explaining it");
  assert.doesNotMatch(intro, /plugins\/desk\/docs/u, "using-desk must point at the installed RFC path the hooks append, not a repository-relative path");

  assert.doesNotMatch(section(skill, "Engineering"), /Work on the channel/u, "the foundation must not read as permission to commit straight to the channel");
  assert.doesNotMatch(skill, /froz|freez/iu, "using-desk must not describe frozen candidates or freezing: work tracks channels");
  assert.doesNotMatch(skill, /durable naming/iu, "the agent owns naming; it is not a human gate");
  // Procedure lives in the owning skill: the frontloading checklist in interaction-style, the estimate and own-action
  // citation rules in evidence-discipline.
  assert.doesNotMatch(skill, /settings only they can change/iu, "the frontloading checklist belongs to interaction-style");
  assert.doesNotMatch(skill, /historical data|carries no number|estimate/iu, "the estimate rule belongs to evidence-discipline");
  assert.doesNotMatch(skill, /own actions link/iu, "the own-action citation rule belongs to evidence-discipline");

  // Rules owned elsewhere: send approval (operator-voice-comments), human pull request approval
  // (repository policy) and the hard-wrap rule (Plain Language).
  assert.doesNotMatch(skill, /hard-wrap|physical line/iu, "the hard-wrap rule belongs to Plain Language");
  assert.doesNotMatch(skill, /ask_user|AskUserQuestion/u, "the shared conversation rule must not name a harness-specific question tool");
  assert.doesNotMatch(skill, /human (?:PR|pull request) approval|approve the pull request/iu, "human PR approval is repository policy");
  assert.doesNotMatch(skill, /approv\w* (?:of )?(?:that |the )?content|in the (?:human's|operator's) (?:name|voice)/iu, "send approval belongs to operator-voice-comments");

  // Injected at every startup, so it stays compact: each rule is a sentence or two and procedure lives in the owning
  // skill. The ceiling rose from 6500 to 7500 bytes for the four collaboration rules Ari approved on 2026-09-25, and
  // from 7500 to 7900 bytes for the durable-output-first sentence and the desk-problem pointer (Part 9 of the
  // agents-never-fight-the-desk plan, 2026-09-28), then from 7900 to 8000 bytes for the child-agent stand-down
  // sentence in "Child agents" (2026-09-29), then from 8000 to 8150 bytes for the two declared-focus sentences (2026-10-05), which the factory's binding rests on; then from 8150 to 8600 bytes for the delivery and sign-off section (2026-10-05), whose sentences the sign-off record rests on; then down to 8000 bytes (round AJ): the whole SessionStart context has to stay under Claude Code's 10,000-character limit, and `start_hook.test.js` holds it to 9,500 with long paths, so a further addition has to justify its size and make room by moving a procedure to the skill that owns it. The aim-at-what-the-human-feels paragraph in Human and agent and its clauses in Authority and Waste judgment (2026-11-09) paid for themselves by moving sentences the owning skills already carry word for word: the peer-handoff rule and the model choice to `work-orchestration`, the CI-download grant to `fast-honest-ci`, and the child sign-off duplicate to Delivery and sign-off; "no second lifecycle policy" and "folds returned evidence into the same task" went too, since `task-lifecycle` and `work-orchestration` own both. "Durable context" shrank to a trigger line (2026-11-11): its uncovered sentences moved word for word to `interaction-style` and `task-lifecycle`, and the rest were already stated in `session-resumption`, `interaction-style` and `git-hygiene`. The ceiling rose from 5300 to 5900 bytes for the paragraph on a job that keeps failing (#4076); `start_hook.test.js` still holds the whole context to its own limit.
  // From 5900 to 6200 bytes for making all of what was asked (2026-12-30): what those sentences stop happens in ordinary turns, before any skill loads.
  const skillBytes = Buffer.byteLength(skill, "utf8");
  assert.ok(skillBytes >= 2500 && skillBytes <= 6200, `using-desk should stay about 2.5-6.2 KB; found ${skillBytes} bytes`);

  assert.doesNotMatch(
    skill,
    /git fetch origin|git pull origin main|git rev-list --count HEAD\.\.origin\/main|git worktree add/u,
    "using-desk must keep detailed git procedure in git-hygiene instead of duplicating it",
  );

  assert.doesNotMatch(
    skill,
    /(?<!not\s)\bonly\b[^.\n]{0,80}\b(final|terminal)[ -]?(delivery|state|stage)\b/iu,
    "using-desk must not regress to terminal-state-only visual proof guidance",
  );

  assert.doesNotMatch(skill, /\bADO\b|\bTeams\b|\bMicrosoft\b|\bPWF\b|submissionId|approvals_create/u);

  checkStartupHooks(skill);

  // The foundation says to declare focus; each skill that chooses a task says where, once.
  for (const [name, phrase] of [
    ["session-start", "task_focus"],
    ["session-start", "a new task is declared by `task_create` with `focus: true`"],
    ["session-resumption", "task_focus"],
    ["task-lifecycle", "task_focus"],
    ["task-lifecycle", "`clear: true`"],
    ["start-task", "`focus: true`"],
    ["using-superpowers-with-desk", "Never call task_focus"],
  ]) {
    assert.ok(read(path.join(pluginRoot, "skills", name, "SKILL.md")).includes(phrase), `${name} must mention ${phrase}`);
  }

  console.log("using-desk foundation contract passed.");
}

main();

// The real newcomers.mjs, against a made-up tenant (newcomers-microsoft.js) whose connections fail on request.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = process.env.NEWCOMERS ?? fileURLToPath(new URL("../newcomers.mjs", import.meta.url));
const MICROSOFT = new URL("newcomers-microsoft.js", import.meta.url).href;
const HELPER = "Ouro newcomers desk.example setup";
const home = mkdtempSync(join(tmpdir(), "open-newcomers-"));
after(() => rmSync(home, { recursive: true, force: true }));
writeFileSync(join(home, "az"), "#!/bin/sh\necho made-up\n");
chmodSync(join(home, "az"), 0o755);

let runs = 0;
function run(command, plan = [], { started = { app: "no", off: "on" }[command] ?? "made", node = [], options = "" } = {}) {
  const RECORD = join(home, `${(runs += 1)}.json`);
  const env = { PATH: `${home}:${process.env.PATH}`, HOME: home, TENANT: "made-up", CLIENT: "desk-app", SERVICE: "https://desk.example", PLAN: JSON.stringify(plan), STARTED: started, NODE_OPTIONS: options, RECORD };
  return new Promise((done) => execFile(process.execPath, [...node, "--import", MICROSOFT, SCRIPT, command], { env, timeout: 60_000 }, (error, said, more) => {
    const { tenant, ...record } = JSON.parse(readFileSync(RECORD, "utf8"));
    const helpers = [...tenant.applications, ...tenant.servicePrincipals, ...tenant.gone].filter(({ displayName }) => displayName === HELPER);
    done({ code: error?.code ?? 0, said, more, tenant, helpers, ...record });
  }));
}

const did = {
  app: ({ said, tenant }) => { assert.equal(said, `${tenant.applications[0].appId}\n`); assert.equal(tenant.applications.length, 1); assert.equal(tenant.assigned.length, 1); },
  on: ({ said, tenant }) => { assert.match(said, /^On\. /); assert.equal(tenant.customAuthenticationExtensions.length, 1); assert.equal(tenant.authenticationEventListeners.length, 1); },
  off: ({ said, tenant }) => { assert.match(said, /^Off\. /); assert.equal(tenant.customAuthenticationExtensions.length + tenant.authenticationEventListeners.length, 0); },
};
const count = (list, what) => list.filter((one) => one.includes(what)).length;
function worked(command, result) {
  assert.equal(result.code, 0, result.more);
  did[command](result);
  assert.deepEqual(result.helpers, [], "the setup app is gone, from the deleted items too");
}

for (const command of ["app", "on", "off"]) {
  test(`${command} carries on when every request first fails to connect, the clean-up's included`, async () => {
    const smooth = await run(command);
    worked(command, smooth);
    for (const how of ["port closed", "cut before TLS", "every address timed out", "connect timed out", "name not found"]) {
      const result = await run(command, [{ on: "* ", how, every: 2 }]);
      worked(command, result);
      assert.deepEqual(result.arrived, smooth.arrived, `${how}: everything arrives once, as it does on a good connection`);
      assert.equal(result.tried.length, 2 * smooth.tried.length);
    }
  });
}

for (const [what, on] of [["a GET", "GET /v1.0/applications"], ["a POST", "POST /v1.0/applications"], ["the token request", "POST /made-up/oauth2/v2.0/token"], ["the check that the service is ready", "POST /newcomer"], ["the clean-up", "DELETE /v1.0/applications"], ["the end of the clean-up", "DELETE /v1.0/directory/deletedItems"]]) {
  test(`${what} that can't connect is tried again, a few times`, async () => {
    const result = await run("on", [{ on, how: "connect timed out", times: 5 }]);
    worked("on", result);
    assert.match(result.more, /Couldn't connect to \S+ \(UND_ERR_CONNECT_TIMEOUT\)\. Trying again/);
  });
}

const POSTS = ["/v1.0/applications", "/v1.0/servicePrincipals", "/appRoleAssignments", "/addPassword", "/oauth2/v2.0/token", "/newcomer", "/customAuthenticationExtensions", "/authenticationEventListeners"];
test("a POST that arrived, or may have, is never sent twice", async () => {
  for (const post of POSTS) {
    for (const how of ["lost after it arrived", "moved", "moved nearby", "read timed out", "one address got further", "answer timed out", "reset", "no reason"]) {
      const result = await run("on", [{ on: `POST ${post}`, how }]);
      const same = result.tried.filter((one) => one.startsWith("POST ") && one.includes(post));
      assert.notEqual(result.code, 0, `${post}, ${how}`);
      assert.equal(same.length, 1, `${post}, ${how}`);
      assert.ok(result.arrived.filter((one) => one.startsWith("POST ") && one.includes(post)).length <= 1, `${post}, ${how}`);
      assert.deepEqual(result.helpers, [], `${post}, ${how}: the setup app is gone`);
    }
  }
});

test("a POST that Microsoft had and failed is never sent twice", async () => {
  for (const post of POSTS) {
    const result = await run("on", [{ on: `POST ${post}`, how: "refused by Microsoft" }]);
    assert.equal(result.code, 1, post);
    assert.equal(result.arrived.filter((one) => one.startsWith("POST ") && one.includes(post)).length, 1, post);
    assert.deepEqual(result.helpers, [], `${post}: the setup app is gone`);
  }
});

test("a POST that Microsoft turned down, because something new isn't listed yet, is tried again", async () => {
  for (const post of ["/v1.0/servicePrincipals", "/appRoleAssignments", "/addPassword", "/oauth2/v2.0/token", "/customAuthenticationExtensions", "/authenticationEventListeners"]) worked("on", await run("on", [{ on: `POST ${post}`, how: "turned down", times: 2 }]));
});

test("a redirect is followed for anything but a POST, the clean-up included", async () => {
  worked("on", await run("on", [{ on: "GET /v1.0/servicePrincipals?$filter=displayName", how: "moved nearby", times: 1e9 }]));
  for (const method of ["GET", "PATCH", "DELETE"]) for (const command of ["app", "on", "off"]) worked(command, await run(command, [{ on: `${method} `, how: "moved nearby", times: 1e9 }]));
  // The address it moved to can't be reached the first time.
  for (const method of ["GET", "PATCH", "DELETE"]) worked("on", await run("on", [{ on: `${method} `, how: "moved" }]));
});

test("each address gets longer to connect than Node gives it, or the time the person gave", async () => {
  assert.equal((await run("on")).eachAddress, 5_000);
  for (const time of [400, 9_000]) {
    const flag = `--network-family-autoselection-attempt-timeout=${time}`;
    assert.equal((await run("on", [], { node: [flag] })).eachAddress, time);
    assert.equal((await run("on", [], { options: flag })).eachAddress, time);
  }
});

test("a setup app an earlier run left goes when the clean-up works, and stays when nothing connects", async () => {
  worked("on", await run("on", [], { started: "left" }));
  const unreached = await run("on", [{ on: "* ", how: "port closed", times: 1e9 }], { started: "left" });
  assert.equal(unreached.code, 1);
  assert.match(unreached.more, /no-connection: /);
  assert.equal(unreached.helpers.length, 2);
  const kept = await run("on", [{ on: "DELETE ", how: "port closed", times: 1e9 }], { started: "left" });
  assert.equal(kept.code, 1);
  assert.match(kept.more, /setup-app-left: /);
  assert.equal(kept.helpers.length, 2);
});

test("with no connection at all it stops, says why, and says if the setup app is left", async () => {
  const never = await run("on", [{ on: "* ", how: "port closed", times: 1e9 }]);
  assert.equal(never.code, 1);
  assert.equal(never.tried.length, 6);
  assert.match(never.more, /no-connection: graph\.microsoft\.com couldn't be reached \(ECONNREFUSED\)/);
  assert.doesNotMatch(never.more, /setup-app-left/);

  const later = await run("on", [{ on: "POST /addPassword", how: "connect timed out", times: 1e9 }, { on: "DELETE ", how: "connect timed out", times: 1e9 }]);
  assert.equal(later.code, 1);
  assert.equal(count(later.tried, "/addPassword"), 6);
  assert.equal(count(later.tried, "DELETE "), 6);
  assert.match(later.more, /setup-app-left: [^\n]*\nno-connection: graph\.microsoft\.com couldn't be reached/);
  assert.equal(later.helpers.length, 2);
});

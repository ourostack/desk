import assert from "node:assert/strict";
import { test } from "node:test";
import { memberAt, settingsFor } from "../cloudflare/crews.js";

const key = (letter) => letter.repeat(32);
const env = {
  CREW_HOST: "crew.example.com",
  CREWS: JSON.stringify({
    birch: { repo: "made/birch", members: { alex: key("a"), sam: key("b") } },
    cedar: { repo: "made/cedar", members: { kim: key("c") } },
  }),
  DESK_REPO: "made/private",
  DESK_ALLOWED_LOGINS: "alex",
  DESK_APP_ID: "1",
  DESK_VERSION: "abc",
  DESK_D1_DATABASE_ID: "accounts",
  CLOUDFLARE_API_TOKEN: "cloudflare",
};

test("a link leads to its own member and any other address to nobody", () => {
  assert.deepEqual(memberAt(`/mcp/${key("b")}`, env), { object: "crew:birch", alias: "sam", moved: false });
  assert.deepEqual(memberAt(`/mcp/${key("c")}`, env), { object: "crew:cedar", alias: "kim", moved: false });
  for (const path of ["/", "/mcp", "/mcp/", "/mcp/sam", `/mcp/${key("d")}`, `/mcp/${key("a")}/more`, "/healthz"]) assert.equal(memberAt(path, env), null, path);
  assert.equal(memberAt(`/mcp/${key("a")}`, {}), null);
  assert.equal(memberAt("/mcp/short", { CREWS: JSON.stringify({ birch: { repo: "made/birch", members: { sam: "short" } } }) }), null, "a key too short to be safe never works");
});

test("a Crew's container gets its own repository, no key, and nothing of the main desk's", () => {
  const settings = settingsFor("crew:birch", env);
  assert.equal(settings.DESK_REPO, "made/birch");
  assert.equal(settings.DESK_PUBLIC_URL, "https://crew.example.com");
  assert.equal(settings.DESK_APP_ID, "1");
  assert.equal(settings.DESK_VERSION, "abc", "it runs the code this Worker was deployed with");
  assert.equal(settings.DESK_CREW, "on");
  assert.doesNotMatch(JSON.stringify(settings), new RegExp(`private|accounts|cloudflare|${key("a")}|${key("c")}`));
  assert.equal(settingsFor("primary", env), env);
  assert.deepEqual(settingsFor("check", { DESK_REPO: "someone/desk", DESK_CHECK_REPO: "made/up", A: "1" }), { DESK_REPO: "made/up", DESK_CHECK_REPO: "made/up", A: "1" });
  assert.equal(settingsFor(undefined, env), env);
});

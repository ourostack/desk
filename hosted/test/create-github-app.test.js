import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  APP_SECRETS,
  appManifest,
  convertManifestCode,
  createdHandler,
  ensureAppCanStoreSecrets,
  installUrl,
  manifestFormPage,
  restartRevision,
  secretsFromConversion,
  setSecrets,
  waitForInstallation,
} from "../infra/create-github-app.mjs";

const CONVERSION = {
  id: 424242,
  slug: "ouro-desk",
  html_url: "https://github.com/apps/ouro-desk",
  client_id: "Iv23liCLIENT",
  client_secret: "client-secret-value",
  webhook_secret: null,
  pem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
};
const TARGET = { app: "ouro-desk-hosted", resourceGroup: "rg-ouro-work-substrate", subscription: "sub-id" };
const AZ_TARGET = ["--name", "ouro-desk-hosted", "--resource-group", "rg-ouro-work-substrate", "--subscription", "sub-id"];
const WITH_REFERENCE = JSON.parse(readFileSync(new URL("./fixtures/containerapp-shown.json", import.meta.url), "utf8"));
const SHOWN = structuredClone(WITH_REFERENCE);
SHOWN.properties.configuration.secrets = SHOWN.properties.configuration.secrets.map(({ name }) => ({ name }));
function fakeAzure({ shown = SHOWN, after = shown, update = () => {} } = {}) {
  const stored = new Map(shown.properties.configuration.secrets.map(({ name }) => [name, APP_SECRETS.includes(name) ? "unset" : `fixture-${name}`]));
  const calls = [];
  let written = false;
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[1] === "show") return JSON.stringify(written ? after : shown);
    if (args[1] === "secret" && args[2] === "list" && args.includes("--show-values")) {
      return JSON.stringify([...stored].map(([name, value]) => ({ name, value })));
    }
    if (args[1] !== "update" || !args.includes("--yaml")) throw new Error("Unexpected Azure call");
    const file = args[args.indexOf("--yaml") + 1];
    const document = JSON.parse(readFileSync(file, "utf8"));
    for (const { name, value } of document.properties.configuration.secrets) {
      if (value !== undefined) stored.set(name, value);
    }
    written = true;
    update({ file, document, stored });
    return "";
  };
  return { run, calls, stored };
}

test("the app is checked for unsupported Key Vault references before App creation", async () => {
  const { run } = fakeAzure({ shown: WITH_REFERENCE });
  await assert.rejects(ensureAppCanStoreSecrets({ ...TARGET, run }), /Key Vault reference.*before creating/i);
  await ensureAppCanStoreSecrets({ ...TARGET, run: fakeAzure().run });
});

test("a Key Vault reference added after preflight is not sent to Azure CLI", async () => {
  await ensureAppCanStoreSecrets({ ...TARGET, run: fakeAzure().run });
  const { run, calls } = fakeAzure({ shown: WITH_REFERENCE });
  await assert.rejects(setSecrets({ secrets: secretsFromConversion(CONVERSION), ...TARGET, run }), /Key Vault reference/i);
  assert.ok(!calls.some((args) => args.includes("update")));
});

test("an existing credential, even one saved after preflight, is never overwritten", async () => {
  const { run, calls, stored } = fakeAzure();
  await ensureAppCanStoreSecrets({ ...TARGET, run });
  stored.set("desk-app-key", "already-stored");
  await assert.rejects(ensureAppCanStoreSecrets({ ...TARGET, run }), /unset placeholders/);
  await assert.rejects(setSecrets({ secrets: secretsFromConversion(CONVERSION), ...TARGET, run }), /unset placeholders/);
  assert.ok(!calls.some((args) => args.includes("update")));
  assert.equal(stored.get("desk-app-key"), "already-stored");
});

test("the write checks the App credentials and unchanged secrets by value", async () => {
  for (const [name, reason] of [["desk-app-key", /desk-app-key.*did not match/i], ["desk-signing-key", /another container app secret changed/i]]) {
    const { run } = fakeAzure({ update: ({ stored }) => stored.set(name, "unexpected") });
    await assert.rejects(setSecrets({ secrets: secretsFromConversion(CONVERSION), ...TARGET, run }), reason);
  }
});

test("the manifest describes the Ouro Desk App with only the permissions hosted Desk needs and no webhook", () => {
  assert.deepEqual(appManifest({ publicUrl: "https://desk.ouro.bot", redirectUrl: "http://127.0.0.1:8787/created" }), {
    name: "Ouro Desk",
    url: "https://desk.ouro.bot",
    callback_urls: [
      "https://desk.ouro.bot/oauth/github/callback",
      "https://ouro-desk-hosted.blueflower-44af4710.eastus2.azurecontainerapps.io/oauth/github/callback",
    ],
    redirect_url: "http://127.0.0.1:8787/created",
    public: true,
    request_oauth_on_install: false,
    default_permissions: { contents: "write", pull_requests: "read", metadata: "read" },
    hook_attributes: { url: "https://desk.ouro.bot/", active: false },
  });
});

test("the manifest's callbacks cover both the Azure address and desk.ouro.bot, so the DNS cut-over needs no App change", () => {
  const both = [
    "https://desk.ouro.bot/oauth/github/callback",
    "https://ouro-desk-hosted.blueflower-44af4710.eastus2.azurecontainerapps.io/oauth/github/callback",
  ];
  const onAzure = appManifest({ publicUrl: "https://ouro-desk-hosted.blueflower-44af4710.eastus2.azurecontainerapps.io/", redirectUrl: "x" });
  assert.equal(onAzure.url, "https://ouro-desk-hosted.blueflower-44af4710.eastus2.azurecontainerapps.io");
  assert.deepEqual(onAzure.callback_urls, [both[1], both[0]]);
  const elsewhere = appManifest({ publicUrl: "https://test.example", redirectUrl: "x" });
  assert.deepEqual(elsewhere.callback_urls, ["https://test.example/oauth/github/callback", ...both]);
});

test("the form page posts the manifest and state to the organization's new-App page and submits itself", () => {
  const manifest = appManifest({ publicUrl: "https://desk.ouro.bot", redirectUrl: "http://127.0.0.1:8787/created" });
  const html = manifestFormPage({ org: "ourostack", manifest, state: "st4te" });
  assert.match(html, /<form[^>]+method="post"[^>]+action="https:\/\/github\.com\/organizations\/ourostack\/settings\/apps\/new\?state=st4te"/);
  const value = html.match(/name="manifest" value="([^"]*)"/)[1];
  const decoded = value.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  assert.deepEqual(JSON.parse(decoded), manifest);
  assert.match(html, /\.submit\(\)/);
});

test("convertManifestCode posts the code to GitHub's conversion endpoint and returns the App", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json(CONVERSION, { status: 201 });
  };
  assert.deepEqual(await convertManifestCode("abc123", { fetch }), CONVERSION);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.github.com/app-manifests/abc123/conversions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers.accept, "application/vnd.github+json");
});

test("convertManifestCode refuses a code that is not a plain token, and reports GitHub's refusal", async () => {
  const fetch = async () => Response.json({ message: "Not Found" }, { status: 404 });
  await assert.rejects(convertManifestCode("../x", { fetch }), /code/);
  await assert.rejects(convertManifestCode("abc", { fetch }), /404/);
});

test("the conversion maps onto the Container App's secrets", () => {
  assert.deepEqual(secretsFromConversion(CONVERSION), [
    { name: "desk-app-id", value: "424242" },
    { name: "desk-app-client-id", value: "Iv23liCLIENT" },
    { name: "desk-app-client-secret", value: "client-secret-value" },
    { name: "desk-app-key", value: CONVERSION.pem },
  ]);
  assert.deepEqual(APP_SECRETS, ["desk-app-id", "desk-app-client-id", "desk-app-client-secret", "desk-app-key"]);
  assert.throws(() => secretsFromConversion({ ...CONVERSION, pem: "" }), /pem/);
});

for (const fails of [false, true]) {
  test(`setSecrets uses private files and removes them after ${fails ? "failure" : "success"}`, async () => {
    const secrets = secretsFromConversion(CONVERSION);
    let observed;
    const { run, calls } = fakeAzure({
      update: ({ file, document }) => {
        observed = { file, document, dirMode: statSync(dirname(file)).mode, mode: statSync(file).mode };
        if (fails) throw new Error(`bad input ${CONVERSION.client_secret} ${CONVERSION.pem}`);
      },
    });
    if (fails) {
      await assert.rejects(setSecrets({ secrets, ...TARGET, run }), (error) => {
        assert.match(error.message, /may already be stored/);
        for (const { value } of secrets) assert.ok(!error.message.includes(value));
        assert.ok(!error.message.includes(CONVERSION.pem.split("\n")[1]));
        return true;
      });
    } else await setSecrets({ secrets, ...TARGET, run });
    const { file, document, dirMode, mode } = observed;
    assert.equal(dirMode & 0o777, 0o700);
    assert.equal(mode & 0o777, 0o600);
    for (const { name, value } of secrets) {
      assert.ok(document.properties.configuration.secrets.find((entry) => entry.name === name).value === value);
      assert.ok(!calls.flat().some((arg) => arg.includes(value)));
    }
    assert.doesNotThrow(() => createPrivateKey(document.properties.configuration.secrets.find(({ name }) => name === "desk-app-key").value));
    assert.deepEqual(document.properties.configuration.secrets.map(({ name }) => ({ name })), SHOWN.properties.configuration.secrets);
    assert.deepEqual(document.properties.template, SHOWN.properties.template);
    assert.deepEqual(document.identity, SHOWN.identity);
    assert.equal(calls.filter((args) => args.includes("update")).length, 1);
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(dirname(file)), false);
  });
}

test("restartRevision restarts the latest ready revision, and refuses when there is none", async () => {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    return args.includes("show") ? "ouro-desk-hosted--0000003\n" : "";
  };
  await restartRevision({ ...TARGET, run });
  assert.deepEqual(calls, [
    ["az", "containerapp", "show", ...AZ_TARGET, "--query", "properties.latestReadyRevisionName", "--output", "tsv"],
    ["az", "containerapp", "revision", "restart", ...AZ_TARGET, "--revision", "ouro-desk-hosted--0000003", "--output", "none"],
  ]);
  await assert.rejects(restartRevision({ ...TARGET, run: async () => "\n" }), /no ready revision/);
});

test("waitForInstallation polls the desk repository's installation with an App JWT until it exists", async () => {
  const statuses = [404, 404, 200];
  const seen = [];
  const sleeps = [];
  const fetch = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    return Response.json({}, { status: statuses.shift() });
  };
  await waitForInstallation({ conversion: CONVERSION, repo: "arimendelow/desk", fetch, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(seen.length, 3);
  assert.equal(seen[0].url, "https://api.github.com/repos/arimendelow/desk/installation");
  assert.match(seen[0].auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(sleeps, [5000, 5000]);
});

test("a missing installation waits until the deadline; a refusal stops immediately", async () => {
  let clock = 0;
  const notFound = async () => Response.json({}, { status: 404 });
  const options = { conversion: CONVERSION, repo: "arimendelow/desk", now: () => clock, timeoutMs: 10_000 };
  await assert.rejects(waitForInstallation({ ...options, fetch: notFound, sleep: async (ms) => (clock += ms) }), /api.github.com reported no installation.*revision restart/);
  assert.equal(clock, 10_000);
  await assert.rejects(waitForInstallation({ ...options, fetch: async () => Response.json({}, { status: 401 }), sleep: assert.fail }), /401.*revision restart/);
});

test("installation polling retries lost answers and server failures without repeating conversion", async () => {
  let conversions = 0;
  let checks = 0;
  const fetch = async (url) => {
    if (url.includes("/conversions")) {
      conversions += 1;
      return Response.json(CONVERSION, { status: 201 });
    }
    checks += 1;
    if (checks === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
    return Response.json({}, { status: checks === 2 ? 503 : 200 });
  };
  const conversion = await convertManifestCode("abc", { fetch });
  await waitForInstallation({ conversion, repo: "example/desk", fetch, sleep: async () => {} });
  assert.equal(conversions, 1);
  assert.equal(checks, 3);
});

test("an unanswered installation wait names the host and restart command", async () => {
  let clock = 0;
  const starts = [];
  const signals = [];
  await assert.rejects(waitForInstallation({
    conversion: CONVERSION, repo: "example/desk", target: TARGET,
    fetch: async (_url, { signal }) => {
      starts.push(clock);
      signals.push(signal);
      clock += 1000;
      if (starts.length % 2 === 0) return new Response("", { status: 503 });
      throw new TypeError("fetch failed");
    },
    now: () => clock, sleep: async (ms) => (clock += ms),
  }), (error) => {
    assert.match(error.message, /api\.github\.com/);
    assert.match(error.message, /30 minutes/);
    assert.match(error.message, /az containerapp revision restart/);
    assert.match(error.message, /latestReadyRevisionName/);
    return true;
  });
  assert.equal(clock, 30 * 60_000);
  assert.equal(starts.length, 300);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test("the install URL opens the App's installation page", () => {
  assert.equal(installUrl(CONVERSION), "https://github.com/apps/ouro-desk/installations/new");
});

// Runs the /created handler with a fake GitHub and az, and captures what it prints.
async function created(search, { fetch, run } = {}) {
  const printed = [];
  const handle = createdHandler({
    state: "st4te",
    ...TARGET,
    fetch: fetch ?? (async () => Response.json(CONVERSION, { status: 201 })),
    run: run ?? fakeAzure().run,
    print: (line) => printed.push(line),
  });
  const result = await handle(new URLSearchParams(search));
  return { result, printed: printed.join("\n") };
}

test("the /created handler stores the secrets, prints the install URL and never prints a secret", async () => {
  const { run, calls } = fakeAzure();
  const { result, printed } = await created("code=abc&state=st4te", { run });
  assert.equal(result.ok, true);
  assert.equal(result.conversion.id, CONVERSION.id);
  assert.deepEqual(calls.map((args) => args[2]), ["show", "secret", "update", "show", "secret"]);
  assert.match(printed, /https:\/\/github\.com\/apps\/ouro-desk\/installations\/new/);
  assert.match(printed, /arimendelow\/desk/);
  for (const secret of [CONVERSION.client_secret, CONVERSION.pem.split("\n")[1], CONVERSION.client_id]) {
    assert.equal(printed.includes(secret), false);
    assert.equal(result.html.includes(secret), false);
  }
});

test("the /created handler refuses a wrong state before calling GitHub", async () => {
  let fetched = false;
  const { result } = await created("code=abc&state=other", {
    fetch: async () => {
      fetched = true;
      return Response.json(CONVERSION, { status: 201 });
    },
  });
  assert.equal(result.ok, false);
  assert.equal(fetched, false);
});

test("repeated callbacks never exchange the one-time code again", async () => {
  let release;
  let conversions = 0;
  const pending = new Promise((resolve) => (release = resolve));
  const handle = createdHandler({
    state: "st4te", ...TARGET, print: () => {},
    fetch: async () => { conversions += 1; await pending; return Response.json(CONVERSION, { status: 201 }); },
    run: fakeAzure().run,
  });
  const query = new URLSearchParams("code=abc&state=st4te");
  const first = handle(query);
  const second = handle(query);
  assert.equal(conversions, 1);
  release();
  assert.equal((await second).ok, false);
  assert.equal((await first).ok, true);
  assert.equal((await handle(query)).ok, false);
  assert.equal(conversions, 1);
});

test("a failed or redirected exchange is neither replayed nor echoed in recovery messages", async () => {
  for (const answer of [
    () => { throw new Error(`connection lost: ${CONVERSION.client_secret}`); },
    () => new Response(CONVERSION.client_secret, { status: 201 }),
    () => new Response("", { status: 307, headers: { location: "https://example.invalid/replay" } }),
  ]) {
    const requests = [];
    const printed = [];
    const handle = createdHandler({
      state: "st4te", ...TARGET, print: (line) => printed.push(line),
      fetch: async (_url, init) => { requests.push(init.redirect); return answer(); },
      run: assert.fail,
    });
    const query = new URLSearchParams("code=abc&state=st4te");
    const result = await handle(query);
    assert.equal(result.finished, true);
    assert.equal((await handle(query)).ok, false);
    assert.deepEqual(requests, ["manual"]);
    assert.match(printed.join("\n"), /App may exist.*code may have been used/);
    assert.ok(![...printed, result.html].join("\n").includes(CONVERSION.client_secret));
  }
});

test("a missing code is not reported as a lost exchange", async () => {
  const { result, printed } = await created("state=st4te", { fetch: assert.fail });
  assert.equal(result.ok, false);
  assert.match(printed, /No exchange was sent/);
  assert.doesNotMatch(printed, /may have been used/);
});

test("an uncertain write is never replayed, including after a second callback or setup attempt", async () => {
  const { run, calls } = fakeAzure({ update: () => { throw new Error(CONVERSION.client_secret); } });
  const printed = [];
  const handle = createdHandler({
    state: "st4te", ...TARGET, print: (line) => printed.push(line), run,
    fetch: async () => Response.json(CONVERSION, { status: 201 }),
  });
  const query = new URLSearchParams("code=abc&state=st4te");
  const result = await handle(query);
  assert.equal(result.finished, true);
  assert.equal((await handle(query)).ok, false);
  await assert.rejects(ensureAppCanStoreSecrets({ ...TARGET, run }), /unset placeholders/);
  assert.equal(calls.filter((args) => args.includes("update")).length, 1);
  assert.match(printed.join("\n"), /may already be stored/);
  assert.ok(![...printed, result.html].join("\n").includes(CONVERSION.client_secret));
});

test("a failed post-write identity check distinguishes verified credentials from missing identities", async () => {
  const after = structuredClone(SHOWN);
  after.identity.userAssignedIdentities = {};
  const { result, printed } = await created("code=abc&state=st4te", fakeAzure({ after }));
  assert.equal(result.ok, false);
  assert.doesNotMatch(printed, /Stored its credentials/);
  assert.match(printed, /no longer attached/);
  assert.match(printed, /az containerapp identity assign/);
  assert.match(printed, /credentials were verified/);
  assert.doesNotMatch(printed, /generate a new|may not have been stored/);
});

test("a failed az call is reported without the secret values it carried, with how to recover the lost credentials", async () => {
  const { result, printed } = await created("code=abc&state=st4te", {
    run: async () => {
      throw new Error(`az failed: ${CONVERSION.client_secret} ${CONVERSION.pem}`);
    },
  });
  assert.equal(result.ok, false);
  assert.match(printed, /answer may contain credentials/);
  assert.match(printed, /https:\/\/github\.com\/organizations\/ourostack\/settings\/apps\/ouro-desk/);
  assert.match(printed, /before storing credentials/);
  assert.match(printed, /Do not repeat setup/);
  assert.equal(printed.includes(CONVERSION.client_secret), false);
  assert.equal(printed.includes(CONVERSION.pem.split("\n")[1]), false);
});

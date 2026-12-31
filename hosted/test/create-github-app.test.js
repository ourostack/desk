import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import * as githubApp from "../infra/create-github-app.mjs";
import {
  APP_SECRETS,
  appManifest,
  convertManifestCode,
  createdHandler,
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
const listedSecrets = () => SHOWN.properties.configuration.secrets.map((secret) => {
  const replacement = secretsFromConversion(CONVERSION).find(({ name }) => name === secret.name);
  return replacement ?? secret;
});

test("the app is checked for unsupported Key Vault references before App creation", async () => {
  const run = async () => JSON.stringify(WITH_REFERENCE);
  await assert.rejects(async () => githubApp.ensureAppCanStoreSecrets({ ...TARGET, run }), /Key Vault reference.*before creating/i);
  await githubApp.ensureAppCanStoreSecrets({ ...TARGET, run: async () => JSON.stringify(SHOWN) });
});

test("a Key Vault reference added after preflight is not sent to Azure CLI", async () => {
  await githubApp.ensureAppCanStoreSecrets({ ...TARGET, run: async () => JSON.stringify(SHOWN) });
  let updates = 0;
  const run = async (_command, args) => {
    if (args.slice(0, 2).join(" ") === "containerapp update") updates += 1;
    return JSON.stringify(WITH_REFERENCE);
  };
  await assert.rejects(setSecrets({ secrets: secretsFromConversion(CONVERSION), ...TARGET, run }), /Key Vault reference/i);
  assert.equal(updates, 0);
});

test("a write whose stored credentials differ is not reported as successful", async () => {
  const run = async (_command, args) => {
    if (args.slice(0, 3).join(" ") === "containerapp secret list") {
      return JSON.stringify(listedSecrets().map((entry) => entry.name === "desk-app-key" ? { ...entry, value: "@/tmp/file" } : entry));
    }
    return args.slice(0, 2).join(" ") === "containerapp show" ? JSON.stringify(SHOWN) : "";
  };
  await assert.rejects(setSecrets({ secrets: secretsFromConversion(CONVERSION), ...TARGET, run }), /desk-app-key.*did not match/i);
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
    let file;
    let directory;
    const run = async (command, args) => {
      assert.equal(command, "az");
      if (args.slice(0, 2).join(" ") === "containerapp show") return JSON.stringify(SHOWN);
      if (args.slice(0, 3).join(" ") === "containerapp secret list") {
        assert.ok(args.includes("--show-values"));
        return JSON.stringify(listedSecrets());
      }
      assert.deepEqual(args.slice(0, 2), ["containerapp", "update"]);
      file = args[args.indexOf("--yaml") + 1];
      directory = dirname(file);
      assert.equal(statSync(directory).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const document = JSON.parse(readFileSync(file, "utf8"));
      for (const secret of secrets) assert.equal(document.properties.configuration.secrets.find(({ name }) => name === secret.name).value, secret.value);
      assert.doesNotThrow(() => createPrivateKey(document.properties.configuration.secrets.find(({ name }) => name === "desk-app-key").value));
      assert.deepEqual(document.properties.configuration.secrets.map(({ name }) => name), SHOWN.properties.configuration.secrets.map(({ name }) => name));
      for (const { value } of secrets) assert.ok(!args.some((arg) => arg.includes(value)));
      if (fails) throw new Error(`bad input ${CONVERSION.client_secret} ${CONVERSION.pem}`);
      return "";
    };
    if (fails) {
      await assert.rejects(setSecrets({ secrets, ...TARGET, run }), (error) => {
        for (const { value } of secrets) assert.ok(!error.message.includes(value));
        assert.ok(!error.message.includes(CONVERSION.pem.split("\n")[1]));
        return true;
      });
    } else await setSecrets({ secrets, ...TARGET, run });
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(directory), false);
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

test("waitForInstallation gives up at its deadline and on any answer but 404", async () => {
  let clock = 0;
  const notFound = async () => Response.json({}, { status: 404 });
  const options = { conversion: CONVERSION, repo: "arimendelow/desk", now: () => clock, timeoutMs: 10_000 };
  await assert.rejects(waitForInstallation({ ...options, fetch: notFound, sleep: async (ms) => (clock += ms) }), /not installed .* within/);
  await assert.rejects(waitForInstallation({ ...options, fetch: async () => Response.json({}, { status: 401 }), sleep: async () => {} }), /401/);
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
  await assert.rejects(waitForInstallation({
    conversion: CONVERSION, repo: "example/desk", ...{ target: TARGET },
    fetch: async (_url, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      throw new TypeError("fetch failed");
    },
    now: () => clock, timeoutMs: 10_000, sleep: async (ms) => (clock += ms),
  }), (error) => {
    assert.match(error.message, /api\.github\.com/);
    assert.match(error.message, /az containerapp revision restart/);
    assert.match(error.message, /latestReadyRevisionName/);
    return true;
  });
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
    run: run ?? (async (_command, args) => args.slice(0, 3).join(" ") === "containerapp secret list" ? JSON.stringify(listedSecrets()) : args.slice(0, 2).join(" ") === "containerapp show" ? JSON.stringify(SHOWN) : ""),
    print: (line) => printed.push(line),
  });
  const result = await handle(new URLSearchParams(search));
  return { result, printed: printed.join("\n") };
}

test("the /created handler stores the secrets, prints the install URL and never prints a secret", async () => {
  const runs = [];
  const { result, printed } = await created("code=abc&state=st4te", {
    run: async (command, args) => {
      runs.push(args.slice(0, 2).join(" "));
      if (args.slice(0, 3).join(" ") === "containerapp secret list") return JSON.stringify(listedSecrets());
      return args.slice(0, 2).join(" ") === "containerapp show" ? JSON.stringify(SHOWN) : "";
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.conversion.id, CONVERSION.id);
  assert.deepEqual(runs, ["containerapp show", "containerapp update", "containerapp show", "containerapp secret"]);
  assert.match(printed, /https:\/\/github\.com\/apps\/ouro-desk\/installations\/new/);
  assert.match(printed, /arimendelow\/desk/);
  for (const secret of [CONVERSION.client_secret, CONVERSION.pem.split("\n")[1], CONVERSION.client_id]) {
    assert.equal(printed.includes(secret), false, `printed output must not contain ${secret}`);
    assert.equal(result.html.includes(secret), false, `the page must not contain ${secret}`);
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
      run: async (_command, args) => {
        if (args.slice(0, 2).join(" ") === "containerapp show") return JSON.stringify(SHOWN);
        if (args.slice(0, 3).join(" ") === "containerapp secret list") return JSON.stringify(listedSecrets());
        return "";
      },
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

test("a lost conversion answer is not retried, and the operator is told the App may exist", async () => {
  let conversions = 0;
  const printed = [];
  const handle = createdHandler({
    state: "st4te", ...TARGET, print: (line) => printed.push(line),
    fetch: async () => { conversions += 1; throw new Error("connection lost"); },
  });
  const query = new URLSearchParams("code=abc&state=st4te");
  assert.equal((await handle(query)).ok, false);
  assert.equal((await handle(query)).ok, false);
  assert.equal(conversions, 1);
  assert.match(printed.join("\n"), /App may exist.*code may have been used/);
});

test("a failed post-write identity check does not report credentials stored", async () => {
  let shows = 0;
  const { result, printed } = await created("code=abc&state=st4te", {
    run: async (_command, args) => {
      if (args.slice(0, 3).join(" ") === "containerapp secret list") return JSON.stringify(listedSecrets());
      if (args.slice(0, 2).join(" ") === "containerapp show") {
        shows += 1;
        const shown = structuredClone(SHOWN);
        if (shows > 1) shown.identity.userAssignedIdentities = {};
        return JSON.stringify(shown);
      }
      return "";
    },
  });
  assert.equal(result.ok, false);
  assert.doesNotMatch(printed, /Stored its credentials/);
  assert.match(printed, /no longer attached/);
  assert.match(printed, /az containerapp identity assign/);
  assert.match(printed, /If the credentials are missing/);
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
  assert.match(printed, /client secret and a new private key/);
  assert.equal(printed.includes(CONVERSION.client_secret), false);
  assert.equal(printed.includes(CONVERSION.pem.split("\n")[1]), false);
});

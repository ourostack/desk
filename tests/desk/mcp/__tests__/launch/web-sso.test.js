import { test } from "node:test"
import { strict as assert } from "node:assert"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const sso = require("../../../../../plugins/desk/mcp/web-sso.cjs")
const githubSession = require("../../../../../plugins/desk/mcp/web-github-session.cjs")

test("only GitHub's enterprise SSO path counts as the SSO page, and only Entra's sign-in hosts count as Entra", () => {
  assert.equal(sso.isSsoPage(new URL("https://github.com/enterprises/example/sso")), true)
  assert.equal(sso.isSsoPage(new URL("https://github.com/enterprises/example/sso/?return_to=x")), true)
  assert.equal(sso.isSsoPage(new URL("https://github.com/enterprises/example/settings")), false)
  assert.equal(sso.isSsoPage(new URL("https://ghe.example.test/enterprises/example/sso")), false)
  assert.equal(sso.isSsoPage(null), false, "a page with no readable address is not the SSO page")
  assert.equal(sso.onEntra(new URL("https://login.microsoftonline.com/common/oauth2/authorize")), true)
  assert.equal(sso.onEntra(new URL("https://login.windows.net/common")), true)
  assert.equal(sso.onEntra(new URL("https://login.microsoft.com/common/oauth2/authorize")), true)
  assert.equal(sso.onEntra(new URL("https://github.com/")), false)
  assert.equal(sso.onEntra(null), false)
})

const button = (extra, children = []) => ({ role: "button", ref: "e1", ...extra, children })
const text = (value) => ({ role: "text", text: value })

test("Continue is found by its name or its visible words, and never when hidden, unnamed in text or another button", () => {
  assert.deepEqual(sso.continueIn({ role: "generic", children: [button({ name: "Continue" })] }), { ref: "e1", name: "Continue" })
  assert.deepEqual(sso.continueIn({ role: "generic", children: [button({}, [text(" Continue "), { role: "generic" }])] }), { ref: "e1", name: "Continue" }, "words are read from text children")
  assert.deepEqual(sso.continueIn(button({}, [text("[redacted]"), text(42), text("CONTINUE")])), { ref: "e1", name: "Continue" }, "redacted and non-string text is skipped")
  assert.equal(sso.continueIn(button({ name: "Continue", visible: false })), null, "a hidden button is not pressed")
  assert.equal(sso.continueIn(button({ name: "Continue with GitHub" })), null)
  assert.equal(sso.continueIn({ role: "button", name: "Continue" }), null, "a button without a ref cannot be pressed")
  assert.equal(sso.continueIn({ role: "link", ref: "e2", name: "Continue" }), null)
  const two = { role: "generic", children: [button({ name: "Continue", ref: "first" }), button({ name: "Continue", ref: "second" })] }
  assert.equal(sso.continueIn(two).ref, "first", "the first Continue wins")
})

test("each state's report says what happened, and the ones that need more say what to do meanwhile", () => {
  const renewed = sso.report("renewed")
  assert.equal(renewed.state, "renewed")
  assert.equal(renewed.keepWorking, undefined)
  const person = sso.report("needs_person")
  assert.equal(person.state, "needs_person")
  assert.equal(person.reason, "session_not_present")
  assert.equal(person.headless, true)
  assert.match(person.note, /asked to sign in/u)
  assert.match(person.keepWorking, /browser_context/u)
  assert.match(person.keepWorking, /browser-use/u)
  const locked = sso.report("needs_person", { cookiesLocked: true })
  assert.equal(locked.state, "needs_person")
  assert.equal(locked.reason, "cookies_locked")
  assert.equal(locked.headless, true)
  assert.match(locked.note, /EBUSY/u)
  assert.match(locked.keepWorking, /browser-use/u)
  assert.match(locked.keepWorking, /reopening mine hits the same lock/u)
  const stalled = sso.report("stalled")
  assert.equal(stalled.state, "stalled")
  assert.match(stalled.note, /did not leave it in time/u)
  assert.match(stalled.keepWorking, /press Continue once more/u)
})

test("web-github-session matches GitHub and GHE session-mutating routes across case, slashes, trailing dots and encoding without blocking normal repos (#2730)", () => {
  const blocked = [
    "https://github.com/switch_account",
    "https://github.com/switch_account/",
    "https://github.com/switch_account?return_to=%2Fourostack%2Fdesk",
    "https://GITHUB.COM//Switch_Account//",
    "https://github.com./switch_account",
    "http://github.com/switch_account",
    "https://www.github.com/switch_account",
    "https://github.com/account_switcher",
    "https://github.com/%73witch_account",
    "https://github.com/a/%2e%2e/switch_account",
    "https://github.com/logout",
    "https://github.com/logout?all=1",
    "https://github.com/signup",
    "https://github.com/password_reset",
    "https://github.com/login",
    "https://github.com/login/",
    "https://github.com/login?return_to=%2Ffoo",
    "https://github.com/session",
    "https://github.com/sessions/switch",
    "https://github.com/sessions/two-factor/app",
    "https://github.com/sessions/verified-device",
    "https://github.com/orgs/microsoftopensource/sso",
    "https://github.com/orgs/microsoftopensource/sso/sign_up?return_to=x",
    "https://github.com/orgs/microsoftopensource/saml/consume",
    "https://github.com/orgs/a%2Fb/sso",
    "https://github.com/enterprises/microsoft/sso",
    "https://github.com/enterprises/microsoft/saml/consume",
    "https://github.com/businesses/microsoft/sso",
    "https://github.com/businesses/microsoft/saml/consume",
    "https://github.com/saml/consume",
    "https://github.com/saml/sso",
    "https://github.com/saml/login",
    "https://github.com/saml/initiate",
    "https://microsoft.ghe.com/switch_account",
    "https://CONTOSO.GHE.COM./orgs/eng/sso",
    "https://microsoft.ghe.com/enterprises/microsoft/sso",
    "https://microsoft.ghe.com/logout",
    "https://microsoft.ghe.com/login",
    "https://microsoft.ghe.com/sessions/switch",
  ]
  for (const raw of blocked) {
    assert.equal(githubSession.isProtectedTarget(new URL(raw)), true, `must block ${raw}`)
  }

  const allowed = [
    "https://github.com/",
    "https://github.com/ourostack/desk/issues/2730",
    "https://github.com/microsoft/github-operations/issues/new",
    "https://github.com/orgs/ourostack/repositories",
    "https://github.com/enterprises/microsoft/settings",
    "https://github.com/settings/sessions",
    "https://github.com/login/oauth/authorize?client_id=1",
    "https://github.com/login/device",
    "https://github.com/myorg/login",
    "https://github.com/myorg/logout",
    "https://github.com/myorg/switch_account",
    "https://github.com/myorg/sso",
    "https://github.com/saml/my-library",
    "https://github.com/owner/my%20repo",
    "https://github.com/%E0%A4%A",
    "https://api.github.com/user",
    "https://docs.github.com/en/authentication",
    "https://raw.githubusercontent.com/ourostack/desk/main/README.md",
    "https://microsoft.ghe.com/org/repo/issues/1",
    "https://api.microsoft.ghe.com/login",
    "https://github.com.evil.test/switch_account",
    "https://evil-github.com/logout",
    "https://other.example.test/login",
    "file:///switch_account",
    "about:blank",
  ]
  for (const raw of allowed) {
    assert.equal(githubSession.isProtectedTarget(new URL(raw)), false, `must allow ${raw}`)
  }
  assert.equal(githubSession.isProtectedTarget(null), false)
  assert.equal(githubSession.isProtectedTarget({ protocol: "https:", hostname: "", pathname: "" }), false)

  // Extra test hosts work case-insensitively and fetchPatterns deduplicates and ignores blank entries.
  assert.equal(githubSession.isProtectedTarget(new URL("http://127.0.0.1:8080/switch_account"), ["127.0.0.1"]), true)
  assert.equal(githubSession.isProtectedTarget(new URL("http://127.0.0.1:8080/owner/repo"), ["127.0.0.1"]), false)
  assert.equal(githubSession.isProtectedTarget(new URL("http://127.0.0.2:8080/switch_account"), ["127.0.0.1"]), false)
  assert.deepEqual(githubSession.fetchPatterns(), [
    { urlPattern: "*://github.com*", requestStage: "Request" },
    { urlPattern: "*://www.github.com*", requestStage: "Request" },
    { urlPattern: "*://*.ghe.com*", requestStage: "Request" },
  ])
  assert.deepEqual(githubSession.fetchPatterns(["127.0.0.1", "github.com", ""]), [
    { urlPattern: "*://github.com*", requestStage: "Request" },
    { urlPattern: "*://www.github.com*", requestStage: "Request" },
    { urlPattern: "*://*.ghe.com*", requestStage: "Request" },
    { urlPattern: "*://127.0.0.1*", requestStage: "Request" },
  ])
})

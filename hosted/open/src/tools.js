// The two tools Claude gets, over MCP. Their names, words and inputs come from desk.actions.mts.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import generated from "./generated/mcp.json" with { type: "json" };
import { count, openAccount, savedNote, visited } from "./accounts.js";

const schemas = new CfWorkerJsonSchemaValidator();
const tools = new Map(generated.tools.map((tool) => [tool.name, { check: schemas.getValidator(tool.inputSchema), run: { desk_save: save, desk_search: search }[tool.name] }]));

const INSTRUCTIONS =
  "Desk is this person's own private set of notes, kept between chats. When they ask you to remember something, save it with desk_save. When they ask about something they may have told you before, look with desk_search before you say you don't know. Talk about their notes in plain words; they don't need note names or versions.";

const list = (names) => names.map(({ name, title }) => `- ${name}: ${title}`).join("\n");
const whole = ({ name, version, body }) => `note: ${name}\nversion: ${version}\n\n${body.trim()}`;
// Every refusal has a code, which is counted; ax/cards/mcp-desk-open.json says what each one means.
const refuse = (code, text) => ({ text, code, isError: true });

function wrong({ title, text, note, version, forget }) {
  if (note && !version) return ["needs_version", "Nothing was changed. Changing or forgetting a note needs its version: find the note with desk_search, then call desk_save again with the note and version it gives."];
  if (forget) return note ? null : ["needs_version", "Nothing was removed. Find the note with desk_search, then call desk_save again with its note and version, and forget."];
  if (!text?.trim()) return ["needs_text", "Nothing was saved. Give the note's whole text in text."];
  if (!note && !title?.trim()) return ["needs_title", "Nothing was saved. Give a new note a title: a few plain words to find it by."];
  return null;
}

async function save(args, { env, account, desk }) {
  const problem = wrong(args);
  if (problem) return refuse(...problem);
  const { state, name, version, bytes, commit, note, others } = await desk.save({ ...args, known: account.sent });
  switch (state) {
    case "saved":
      await savedNote(env, account, { bytes, commit }).catch(console.error);
      return {
        text: args.forget
          ? "Removed, and it won't turn up again. Tell them once: a copy stays in their desk's history until they delete the desk."
          : `Saved. A later chat can find it.\nnote: ${name}\nversion: ${version}`,
      };
    case "same":
      return { text: `Already saved, word for word. Nothing changed.\nnote: ${name}\nversion: ${version}` };
    case "waiting":
      if (args.forget) return refuse("save_waiting", "It's gone from their desk, but the second copy doesn't show that yet. Desk keeps trying by itself, so don't ask again. Tell them it's still being removed.");
      return refuse("save_waiting", "That isn't safely saved yet. It's on their desk, but the second copy didn't go through. Desk keeps trying by itself, so don't save it again. Tell them it's still being saved.");
    case "stale":
      return refuse("note_changed", `Nothing was changed, because the note has changed since you read it. This is the note now. Make the change to this text and call desk_save again with this version.\n\n${whole(note)}`);
    case "missing":
      return refuse("note_missing", `Nothing was changed, because there is no note called ${args.note}. ${others.length ? `Their newest notes:\n${list(others)}` : "Their desk is empty."}`);
    case "full":
      return refuse("desk_full", "Nothing was saved, because their desk is full. Everything on it is still there to find. Removing notes doesn't make room, because the desk keeps its history.");
  }
}

async function search(args, { env, account, desk }) {
  const { state, notes, others, total, unsent } = await desk.search({ ...args, known: account.sent });
  const late = unsent ? "\n\nTheir newest change isn't safely saved yet. Desk is still sending it." : "";
  await count(env, account.ours, "search");
  if (!total) return { text: `Their desk is empty.${late}` };
  if (state === "found") return { text: [...notes.map(whole), others.length && `Also matching. Read one by giving its name as note:\n${list(others)}`].filter(Boolean).join("\n\n---\n\n") + late };
  const intro = { missing: `There is no note called ${args.note}.`, nothing: "No note has those words. Look here for the same thing in other words, and read one by giving its name as note.", listed: "Read one by giving its name as note." }[state];
  const text = `${intro} ${others.length < total ? `The newest ${others.length} of their ${total} notes` : `All ${total} of their notes`}:\n${list(others)}${late}`;
  return state === "missing" ? refuse("note_missing", text) : { text };
}

async function run({ name, arguments: args = {} }, context) {
  const tool = tools.get(name);
  if (!tool) return refuse("unknown_door", `There is no tool called ${name}. Desk has desk_save and desk_search.`);
  const { valid, errorMessage } = tool.check(args);
  if (!valid) return refuse("wrong_input", `Nothing was done, because an input wasn't right: ${errorMessage}`);
  const began = Date.now();
  try {
    const result = await tool.run(args, context);
    const seconds = (Date.now() - began) / 1000;
    const limit = [1, 3, 10].find((one) => seconds < one);
    await count(context.env, context.account.ours, `${name}_${limit ? `under_${limit}s` : "over_10s"}`);
    return result;
  } catch (error) {
    console.error(error);
    if (name === "desk_save") return refuse("save_failed", "That may not be saved. Something went wrong on Desk's side. Look for it with desk_search before you try again.");
    return refuse("search_failed", "Desk couldn't look just now. Something went wrong on its side. Try once more.");
  }
}

async function call(params, context) {
  const { text, code, isError = false } = await run(params, context);
  if (code) await count(context.env, context.account.ours, code);
  return { content: [{ type: "text", text }], isError, ...(code && { structuredContent: { code } }) };
}

export const api = {
  async fetch(request, env, ctx) {
    const account = await openAccount(env, ctx.props);
    // Claude answers this by refreshing, which is refused too (index.js), and then asks the person to connect again.
    if (!account) return Response.json({ error: "invalid_token" }, { status: 401, headers: { "www-authenticate": `Bearer error="invalid_token", resource_metadata="${env.PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"` } });
    ctx.waitUntil(visited(env, account));
    // Every answer is one JSON reply, so there is no stream to open.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const server = new Server({ name: "desk", title: "Desk", version: "1.0.0", websiteUrl: env.PUBLIC_URL }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS, jsonSchemaValidator: schemas });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: generated.tools }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => call(params, { env, account, desk: env.DESK.getByName(account.id) }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

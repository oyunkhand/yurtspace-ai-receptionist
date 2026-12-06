import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicModel, VoiceAgent } from "../src/agent/agent.js";
import { callContext, greeting, systemPrompt } from "../src/agent/prompt.js";
import { DemoBackend } from "../src/backend/demo.js";
import { YurtSpaceBackend } from "../src/backend/yurtspace.js";
import { loadConfig } from "../src/config.js";

/*
 * Talk to the receptionist by typing, with the same prompt, tools and backend as a phone call,
 * without spending voice minutes. `pnpm chat` (demo salon) or `pnpm chat +15125550100` to call
 * as a known client. Type "/interrupt some words" to simulate barging in.
 */

const config = loadConfig();
const callerPhone = process.argv[2] ?? "+15125550199";
const backend =
  config.BACKEND === "yurtspace"
    ? new YurtSpaceBackend({ baseUrl: config.YURTSPACE_URL!, secret: config.YURTSPACE_VOICE_SECRET!, slug: config.BUSINESS_SLUG })
    : new DemoBackend({ publicUrl: config.PUBLIC_URL });
const info = await backend.startSession({ callSid: "CA_text", callerPhone });
let clientId = info.caller.clientId;

const agent = new VoiceAgent({
  model: anthropicModel(new Anthropic()),
  modelId: config.AI_MODEL,
  effort: config.AI_EFFORT,
  thinking: config.AI_THINKING,
  system: systemPrompt(info.business),
  runBackendTool: async (name, input) => {
    const out = await backend.runTool({ callSid: "CA_text", callerPhone, clientId, name, input });
    if (out.clientId) clientId = out.clientId;
    if (out.textLink) console.log(`\x1b[35m  [sms → ${callerPhone}] ${out.textLink.url}\x1b[0m`);
    return out;
  },
  onLanguage: (l) => console.log(`\x1b[35m  [language → ${l}]\x1b[0m`),
  onToolEvent: (e) => console.log(`\x1b[2m  [${e.name} ${JSON.stringify(e.input)} → ${JSON.stringify(e.result).slice(0, 300)} (${e.ms}ms)]\x1b[0m`),
  filler: () => "One sec.",
});
const hello = greeting({ ...info, direction: "inbound" });
agent.start(callContext({ ...info, direction: "inbound", language: "en" }), hello);
console.log(`\x1b[36mAgent:\x1b[0m ${hello}`);

const rl = createInterface({ input: process.stdin, output: process.stdout });
for (;;) {
  const line = (await rl.question("\x1b[33mYou:\x1b[0m ")).trim();
  if (!line) continue;
  if (line === "/quit") break;
  if (line.startsWith("/interrupt")) {
    agent.interrupt(line.slice(10).trim());
    continue;
  }
  process.stdout.write("\x1b[36mAgent:\x1b[0m ");
  const started = Date.now();
  let first = 0;
  const result = await agent.respond(line, {
    token: (t) => {
      first ||= Date.now() - started;
      process.stdout.write(t);
    },
    endTurn: () => process.stdout.write(" "),
  });
  console.log(`\x1b[2m  (first token ${first}ms)\x1b[0m`);
  if (result.action) {
    console.log(`\x1b[35m  [${result.action.kind}${result.action.kind === "transfer" ? `: ${result.action.summary}` : ""}]\x1b[0m`);
    break;
  }
}
rl.close();
console.log("usage", agent.usage);

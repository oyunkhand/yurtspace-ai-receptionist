import Anthropic from "@anthropic-ai/sdk";
import { anthropicModel, prewarm, VoiceAgent } from "../src/agent/agent.js";
import { callContext, greeting, systemPrompt } from "../src/agent/prompt.js";
import { DemoBackend } from "../src/backend/demo.js";
import { loadConfig } from "../src/config.js";

/*
 * A scripted text conversation with the real model and the demo salon: a quick check that the
 * prompt, tools and streaming work end to end, without a phone call. `pnpm smoke`.
 */

const config = loadConfig();
const callerPhone = "+15125550177";
const backend = new DemoBackend({ publicUrl: config.PUBLIC_URL });
const info = await backend.startSession({ callSid: "CA_smoke", callerPhone });
// As on a real call: warm the prompt cache while the phone rings.
const anthropic = new Anthropic();
const t0 = Date.now();
await prewarm(anthropic, { key: `smoke-${Date.now()}`, modelId: config.AI_MODEL, effort: config.AI_EFFORT, thinking: config.AI_THINKING, system: systemPrompt(info.business) });
console.log(`(pre-warm ${Date.now() - t0}ms)`);

const agent = new VoiceAgent({
  model: anthropicModel(anthropic),
  modelId: config.AI_MODEL,
  effort: config.AI_EFFORT,
  thinking: config.AI_THINKING,
  system: systemPrompt(info.business),
  runBackendTool: (name, input) => backend.runTool({ callSid: "CA_smoke", callerPhone, clientId: null, name, input }),
  onLanguage: (l) => console.log(`  [language → ${l}]`),
  onToolEvent: (e) => console.log(`  [${e.name} ${JSON.stringify(e.input)} → ${JSON.stringify(e.result).slice(0, 160)} (${e.ms}ms)]`),
  filler: () => "One sec.",
});
const hello = greeting({ ...info, direction: "inbound" });
agent.start(callContext({ ...info, direction: "inbound", language: "en" }), hello);
console.log(`AGENT: ${hello}`);

const lines = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ["Hi, do you have anything for a men's haircut on Tuesday afternoon?", "The first afternoon time is great. I'm Tom. No text needed.", "Yes, book it.", "That's all, thanks!"];
for (const line of lines) {
  console.log(`\nCALLER: ${line}`);
  const started = Date.now();
  let first = 0;
  let out = "";
  const r = await agent.respond(line, { token: (t) => { first ||= Date.now() - started; out += t; }, endTurn: () => (out += " ") });
  console.log(`AGENT (first token ${first}ms, total ${Date.now() - started}ms): ${out.trim()}`);
  if (r.action) {
    console.log(`  [action: ${JSON.stringify(r.action)}]`);
    break;
  }
}
console.log("\nusage", agent.usage);

import { describe, expect, it, vi } from "vitest";
import { VoiceAgent, type AgentOptions } from "../src/agent/agent.js";
import { fakeModel, type Step } from "./fake-model.js";

function setup(script: Step[], over: Partial<AgentOptions> = {}) {
  const { model, requests } = fakeModel(script);
  const spoken: string[] = [];
  let turns = 0;
  const runBackendTool = vi.fn(async (name: string) => ({ result: name === "find_available_times" ? { times: [{ time: "14:00", spoken: "2 PM" }] } : { status: "confirmed" } }));
  const onLanguage = vi.fn();
  const agent = new VoiceAgent({ model, modelId: "claude-haiku-5-5", effort: "low", system: [{ type: "text", text: "sys" }], runBackendTool, onLanguage, filler: () => "One sec.", ...over });
  agent.start("ctx", "Hi, thanks for calling!");
  const speaker = { token: (t: string) => spoken.push(t), endTurn: () => turns++ };
  return { agent, requests, spoken, speaker, runBackendTool, onLanguage, turns: () => turns };
}

describe("VoiceAgent", () => {
  it("streams words to the speaker and keeps the history", async () => {
    const s = setup([{ text: "We open at nine tomorrow." }]);
    const r = await s.agent.respond("When do you open?", s.speaker);
    expect(r).toMatchObject({ status: "done", spoken: "We open at nine tomorrow." });
    expect(s.spoken.join("")).toBe("We open at nine tomorrow.");
    expect(s.turns()).toBe(1);
    expect(s.requests[0]!.output_config).toEqual({ effort: "low" });
    expect(s.agent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("runs tools, says a filler when Claude goes straight to a lookup, then answers", async () => {
    const s = setup([{ tools: [{ name: "find_available_times", input: { service_ids: ["a"], date: "2026-12-10", staff_id: null } }] }, { text: "I have 2 PM free." }]);
    const r = await s.agent.respond("Anything Thursday?", s.speaker);
    expect(s.runBackendTool).toHaveBeenCalledWith("find_available_times", expect.anything());
    expect(s.spoken.join("")).toBe("One sec.I have 2 PM free.");
    expect(r.spoken).toBe("One sec. I have 2 PM free.");
    const toolResult = s.requests[1]!.messages.at(-1)!;
    expect(JSON.stringify(toolResult.content)).toContain("tool_result");
  });

  it("strips markdown before it reaches the speech engine", async () => {
    const s = setup([{ text: "**Sure** — #1 choice." }]);
    await s.agent.respond("hi", s.speaker);
    expect(s.spoken.join("")).toBe("Sure — 1 choice.");
  });

  it("switches language through the session", async () => {
    const s = setup([{ tools: [{ name: "switch_language", input: { language: "es" } }] }, { text: "¡Claro! ¿En qué le ayudo?" }]);
    await s.agent.respond("¿Habla español?", s.speaker);
    expect(s.onLanguage).toHaveBeenCalledWith("es");
    expect(s.spoken.join("")).toBe("¡Claro! ¿En qué le ayudo?");
  });

  it("returns transfer and end actions to the session", async () => {
    const t = setup([{ text: "Connecting you now.", tools: [{ name: "transfer_to_staff", input: { summary: "Wants a refund." } }] }]);
    expect((await t.agent.respond("I want a refund", t.speaker)).action).toEqual({ kind: "transfer", summary: "Wants a refund." });
    const e = setup([{ text: "Bye!", tools: [{ name: "end_call", input: {} }] }]);
    expect((await e.agent.respond("that's all", e.speaker)).action).toEqual({ kind: "end" });
  });

  it("hands a refusal to the team instead of going silent", async () => {
    const s = setup([{ refusal: true }]);
    const r = await s.agent.respond("…", s.speaker);
    expect(r.action?.kind).toBe("transfer");
    expect(s.spoken.join("")).toMatch(/connect you/);
  });

  it("keeps only what the caller heard when they barge in mid-reply", async () => {
    const s = setup([{ text: "We have two, three, and four PM.", hang: true }, { text: "Four PM it is." }]);
    const pending = s.agent.respond("Times Friday?", s.speaker);
    await new Promise((r) => setTimeout(r, 15));
    expect(s.agent.busy).toBe(true);
    s.agent.interrupt("We have two,");
    const r = await pending;
    expect(r.status).toBe("interrupted");
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "We have two,—" }] });
    await s.agent.respond("Four please", s.speaker);
    expect(s.requests[1]!.messages.at(-2)!.content).toEqual([{ type: "text", text: "We have two,—" }]);
  });

  it("trims a finished reply that was still being spoken", async () => {
    const s = setup([{ text: "Your appointment is Friday at 2 PM with Maya, and we'll text you." }]);
    await s.agent.respond("When is it?", s.speaker);
    s.agent.interrupt("Your appointment is Friday");
    expect(s.agent.messages.at(-1)!.content).toEqual([{ type: "text", text: "Your appointment is Friday—" }]);
  });

  it("turns a backend failure into an error result Claude can talk about", async () => {
    const s = setup([{ tools: [{ name: "book_appointment", input: {} }] }, { text: "Sorry, our system is down." }], {
      runBackendTool: async () => {
        throw new Error("503");
      },
    });
    await s.agent.respond("book it", s.speaker);
    expect(JSON.stringify(s.requests[1]!.messages.at(-1)!.content)).toContain("booking_system_unavailable");
  });
});

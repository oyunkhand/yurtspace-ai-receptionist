import { describe, expect, it, vi } from "vitest";
import { DemoBackend } from "../src/backend/demo.js";
import { loadConfig } from "../src/config.js";
import { CallEvents } from "../src/events.js";
import { createLogger } from "../src/logger.js";
import type { Outgoing } from "../src/relay/protocol.js";
import { CallSession } from "../src/relay/session.js";
import { relayToken } from "../src/twilio.js";
import { fakeModel, type Step } from "./fake-model.js";

const NOW = new Date("2026-12-08T15:00:00Z");
const config = loadConfig({ OWNER_PHONE: "+15125550000", VALIDATE_TWILIO_SIGNATURE: "false" });
const log = createLogger("silent");

function setup(script: Step[], token = relayToken("s3cret", "CA1")) {
  const sent: Outgoing[] = [];
  const telephony = { sendSms: vi.fn(async () => undefined), callOut: vi.fn(async () => "CA2") };
  const backend = new DemoBackend({ publicUrl: "https://demo.test", now: () => NOW });
  const close = vi.fn();
  const { model } = fakeModel(script);
  const session = new CallSession(
    { config, backend, model, summarizer: null, telephony, events: new CallEvents(), log, secret: "s3cret", takePrepared: () => undefined, now: () => NOW, speechMs: () => 0 },
    (m) => sent.push(m),
    token,
    close,
  );
  const send = (m: unknown) => session.handle(JSON.stringify(m));
  return { session, sent, send, telephony, close, backend };
}

const setupMsg = (from = "+15125550100") => ({ type: "setup", sessionId: "VX1", callSid: "CA1", from, to: "+15125559999", customParameters: { caller: from, direction: "inbound" } });

describe("CallSession", () => {
  it("closes a socket that doesn't carry our token", async () => {
    const s = setup([], "forged");
    await s.send(setupMsg());
    expect(s.close).toHaveBeenCalled();
  });

  it("answers a prompt as streamed text tokens ending with last", async () => {
    const s = setup([{ text: "We open at nine." }]);
    await s.send(setupMsg());
    await s.send({ type: "prompt", voicePrompt: "When do you open?", lang: "en-US", last: true });
    const texts = s.sent.filter((m) => m.type === "text");
    expect(texts.map((m) => (m as { token: string }).token).join("")).toBe("We open at nine.");
    expect(texts.at(-1)).toMatchObject({ last: true });
  });

  it("ignores partial prompts", async () => {
    const s = setup([]);
    await s.send(setupMsg());
    await s.send({ type: "prompt", voicePrompt: "When do", last: false });
    expect(s.sent).toEqual([]);
  });

  it("sends a language switch to Twilio and speaks Spanish after it", async () => {
    const s = setup([{ tools: [{ name: "switch_language", input: { language: "es" } }] }, { text: "¡Claro!" }]);
    await s.send(setupMsg());
    await s.send({ type: "prompt", voicePrompt: "¿Habla español?", last: true });
    expect(s.sent).toContainEqual({ type: "language", ttsLanguage: "es-US", transcriptionLanguage: "es-US" });
    expect(s.sent.find((m) => m.type === "text" && m.token === "¡Claro!")).toMatchObject({ lang: "es-US" });
  });

  it("transfers on DTMF 0 with the reason in the handoff data", async () => {
    const s = setup([]);
    await s.send(setupMsg());
    await s.send({ type: "dtmf", digit: "0" });
    const end = s.sent.find((m) => m.type === "end") as { handoffData: string };
    expect(JSON.parse(end.handoffData)).toMatchObject({ reason: "transfer", callerPhone: "+15125550100" });
  });

  it("books on the call, texts the deposit link, and texts the owner a summary afterwards", async () => {
    const s = setup([]);
    const slots = (await s.backend.runTool({ callSid: "x", callerPhone: "+1", clientId: null, name: "find_available_times", input: { service_ids: ["sv_balayage"], date: "2026-12-11", staff_id: null } })).result as { times: { time: string }[] };
    const t = slots.times[0]!.time;
    const s2 = setup([
      { text: "Booking that now.", tools: [{ name: "book_appointment", input: { service_ids: ["sv_balayage"], staff_id: null, date: "2026-12-11", time: t, first_name: "Jane", last_name: null, text_confirmation: true } }] },
      { text: "Done! I just texted you the deposit link. Anything else?" },
      { text: "Bye Jane!", tools: [{ name: "end_call", input: {} }] },
    ]);
    await s2.send(setupMsg());
    await s2.send({ type: "prompt", voicePrompt: "Yes, book it", last: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(s2.telephony.sendSms).toHaveBeenCalledWith("+15125550100", expect.stringContaining("/demo/deposit/"));
    await s2.send({ type: "prompt", voicePrompt: "No, that's all", last: true });
    expect(s2.sent.at(-1)).toMatchObject({ type: "end" });
    await s2.session.onClose();
    expect(s2.telephony.sendSms).toHaveBeenLastCalledWith("+15125550000", expect.stringMatching(/^✅ AI receptionist/));
  });
});

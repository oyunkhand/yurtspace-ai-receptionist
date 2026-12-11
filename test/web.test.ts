import { describe, expect, it, vi } from "vitest";
import twilio from "twilio";
import { DemoBackend } from "../src/backend/demo.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { buildServer } from "../src/server.js";
import { CallMeGuard } from "../src/web/call-me.js";
import { fakeModel } from "./fake-model.js";

describe("CallMeGuard", () => {
  it("allows US numbers within the daily limits only", () => {
    const g = new CallMeGuard({ countries: ["US", "CA"], perNumber: 2, total: 3 });
    expect(g.check("(512) 555-0123", "1.1.1.1")).toEqual({ ok: true, e164: "+15125550123" });
    expect(g.check("+15125550123", "1.1.1.1").ok).toBe(true);
    expect(g.check("+15125550123", "1.1.1.2")).toEqual({ ok: false, error: "number_limit" });
    expect(g.check("+442071838750", "1.1.1.1")).toEqual({ ok: false, error: "country_not_supported" });
    expect(g.check("+19005550123", "1.1.1.1").ok).toBe(false); // premium rate
    expect(g.check("hello", "1.1.1.1")).toEqual({ ok: false, error: "invalid_phone" });
  });
});

describe("voice webhooks", () => {
  const config = loadConfig({ PUBLIC_URL: "https://voice.test", TWILIO_AUTH_TOKEN: "tok", TWILIO_ACCOUNT_SID: "AC1", TWILIO_PHONE_NUMBER: "+15125559999", OWNER_PHONE: "+15125550000" });
  const make = () =>
    buildServer({
      config,
      log: createLogger("silent"),
      backend: new DemoBackend({ publicUrl: config.PUBLIC_URL }),
      model: fakeModel([]).model,
      anthropic: null,
      telephony: { sendSms: vi.fn(async () => undefined), callOut: vi.fn(async () => "CA9") },
    });
  const signed = (path: string, params: Record<string, string>) => ({
    method: "POST" as const,
    url: path,
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilio.getExpectedTwilioSignature("tok", `https://voice.test${path}`, params) },
    payload: new URLSearchParams(params).toString(),
  });

  it("rejects unsigned webhooks", async () => {
    const app = await make();
    const res = await app.inject({ method: "POST", url: "/voice/incoming", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "CallSid=CA1&From=%2B15125550100" });
    expect(res.statusCode).toBe(403);
  });

  it("answers with Conversation Relay, a personal greeting and both languages", async () => {
    const app = await make();
    const res = await app.inject(signed("/voice/incoming", { CallSid: "CA1", From: "+15125550100", To: "+15125559999" }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<ConversationRelay");
    expect(res.body).toContain("wss://voice.test/relay?t=");
    expect(res.body).toContain("welcome back to Luna Hair Studio");
    expect(res.body).toContain('code="es-US"');
    expect(res.body).toContain('action="https://voice.test/voice/action"');
  });

  it("rings the owner when the agent hands off, and hangs up otherwise", async () => {
    const app = await make();
    const transfer = await app.inject(signed("/voice/action", { CallSid: "CA1", HandoffData: JSON.stringify({ reason: "transfer", summary: "Refund question" }) }));
    expect(transfer.body).toContain("<Dial");
    expect(transfer.body).toContain("+15125550000");
    const end = await app.inject(signed("/voice/action", { CallSid: "CA1", HandoffData: JSON.stringify({ reason: "end" }) }));
    expect(end.body).toContain("<Hangup/>");
  });

  it("starts an outbound demo call through the guard", async () => {
    const app = await make();
    const ok = await app.inject({ method: "POST", url: "/api/call-me", payload: { phone: "512-555-0123" } });
    expect(ok.json()).toEqual({ ok: true });
    const bot = await app.inject({ method: "POST", url: "/api/call-me", payload: { phone: "512-555-0124", website: "x" } });
    expect(bot.statusCode).toBe(400);
  });
});

describe("demo caller", () => {
  it("answers quickly after a question and waits otherwise", async () => {
    const { replyDelay } = await import("../src/demo/caller.js");
    expect(replyDelay("Which one works for you?")).toBeLessThan(2000);
    expect(replyDelay("One sec, let me check.")).toBeGreaterThan(3000);
  });

  it("reads the persona's language tag and END", async () => {
    const { parseCallerReply } = await import("../src/demo/caller.js");
    expect(parseCallerReply("EN: Hi, do you have anything Tuesday?")).toEqual({ lang: "en-US", text: "Hi, do you have anything Tuesday?" });
    expect(parseCallerReply("ES: ¿Puedo hablar en español?")).toEqual({ lang: "es-US", text: "¿Puedo hablar en español?" });
    expect(parseCallerReply("END")).toBeNull();
  });
});

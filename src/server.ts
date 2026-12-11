import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import formbody from "@fastify/formbody";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { anthropicModel, prewarm, type ModelClient } from "./agent/agent.js";
import { greeting, systemPrompt } from "./agent/prompt.js";
import { DemoBackend } from "./backend/demo.js";
import type { BookingBackend, SessionInfo } from "./backend/types.js";
import { YurtSpaceBackend } from "./backend/yurtspace.js";
import type { Config } from "./config.js";
import { registerDemoCaller } from "./demo/caller.js";
import { CallEvents } from "./events.js";
import type { Logger } from "./logger.js";
import { CallSession } from "./relay/session.js";
import { afterDial, afterRelay, connectRelay, hangup } from "./twiml.js";
import { createTelephony, relayToken, validTwilioSignature, type Telephony } from "./twilio.js";
import { CallMeGuard } from "./web/call-me.js";

type Prepared = SessionInfo & { greeting: string; direction: "inbound" | "outbound"; at: number };

export type ServerDeps = {
  config: Config;
  log: Logger;
  backend?: BookingBackend;
  model?: ModelClient;
  anthropic?: Anthropic | null;
  telephony?: Telephony;
};

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public");

export async function buildServer(deps: ServerDeps) {
  const { config, log } = deps;
  const anthropic = deps.anthropic === undefined ? new Anthropic() : deps.anthropic;
  const backend: BookingBackend =
    deps.backend ??
    (config.BACKEND === "yurtspace"
      ? new YurtSpaceBackend({ baseUrl: config.YURTSPACE_URL!, secret: config.YURTSPACE_VOICE_SECRET!, slug: config.BUSINESS_SLUG })
      : new DemoBackend({ statePath: "data/demo-state.json", publicUrl: config.PUBLIC_URL, sms: config.SMS_ENABLED }));
  const model = deps.model ?? anthropicModel(anthropic ?? new Anthropic());
  const telephony = deps.telephony ?? createTelephony(config, log);
  const events = new CallEvents();
  const secret = config.SESSION_SECRET ?? randomBytes(32).toString("hex");
  const guard = new CallMeGuard({ countries: config.CALL_ME_COUNTRIES.split(",").map((c) => c.trim()), perNumber: config.CALL_ME_PER_NUMBER_PER_DAY, total: config.CALL_ME_TOTAL_PER_DAY });

  // Session info looked up while the call rings, so the greeting can use the caller's name.
  const prepared = new Map<string, Prepared>();
  const takePrepared = (callSid: string) => {
    const p = prepared.get(callSid);
    prepared.delete(callSid);
    return p && Date.now() - p.at < 120_000 ? p : undefined;
  };

  const app = Fastify({ loggerInstance: log, trustProxy: true });
  await app.register(formbody);
  await app.register(websocket);
  await app.register(fastifyStatic, { root: PUBLIC_DIR });

  /** Rejects webhooks that don't carry a valid Twilio signature. */
  const twilioOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    const ok = validTwilioSignature(config, req.headers["x-twilio-signature"] as string | undefined, `${config.PUBLIC_URL}${req.url}`, (req.body ?? {}) as Record<string, string>);
    if (!ok) {
      log.warn({ url: req.url }, "rejected webhook with a bad Twilio signature");
      return reply.code(403).send("forbidden");
    }
  };
  const xml = (reply: FastifyReply, body: string) => reply.type("text/xml").send(body);

  app.get("/health", async () => ({ status: "ok", backend: backend.kind }));

  // ─── Voice webhooks ────────────────────────────────────────────────────

  app.post("/voice/incoming", { preHandler: twilioOnly }, async (req, reply) => {
    const body = req.body as Record<string, string>;
    const outbound = (req.query as Record<string, string>).outbound === "1";
    if (outbound && body.AnsweredBy && body.AnsweredBy !== "human" && body.AnsweredBy !== "unknown") return xml(reply, hangup());
    const callSid = body.CallSid ?? "";
    const callerPhone = (outbound ? body.To : body.From) ?? "";
    const direction = outbound ? "outbound" : "inbound";
    let hello: string;
    try {
      const info = await backend.startSession({ callSid, callerPhone });
      hello = greeting({ ...info, direction });
      prepared.set(callSid, { ...info, greeting: hello, direction, at: Date.now() });
      if (anthropic) {
        void prewarm(anthropic, { key: info.business.slug, modelId: config.AI_MODEL, effort: config.AI_EFFORT, thinking: config.AI_THINKING, system: systemPrompt(info.business) }).catch((error) => log.warn({ err: error }, "cache pre-warm failed"));
      }
    } catch (error) {
      log.error({ err: error }, "backend lookup failed while the phone rang");
      hello = "Thanks for calling! This is the AI receptionist. How can I help?";
    }
    const relayUrl = `${config.PUBLIC_URL.replace(/^http/, "ws")}/relay?t=${relayToken(secret, callSid)}`;
    return xml(reply, connectRelay(config, { relayUrl, greeting: hello, callerPhone, direction }));
  });

  app.post("/voice/action", { preHandler: twilioOnly }, async (req, reply) => {
    const body = req.body as Record<string, string>;
    let handoff: { reason: string; summary?: string; callerPhone?: string } | null = null;
    try {
      handoff = body.HandoffData ? JSON.parse(body.HandoffData) : null;
    } catch {
      handoff = null;
    }
    if (handoff?.reason === "transfer" && config.OWNER_PHONE) {
      // The person picking up sees why the caller is coming through.
      await telephony.sendSms(config.OWNER_PHONE, `📞 Incoming transfer from your AI receptionist: ${handoff.summary ?? ""}`).catch(() => undefined);
    }
    return xml(reply, afterRelay(config, handoff));
  });

  app.post("/voice/after-dial", { preHandler: twilioOnly }, async (req, reply) => xml(reply, afterDial((req.body as Record<string, string>).DialCallStatus)));

  app.post("/voice/status", { preHandler: twilioOnly }, async (req) => {
    const b = req.body as Record<string, string>;
    log.info({ callSid: b.CallSid, status: b.CallStatus, duration: b.CallDuration }, "call status");
    return "";
  });

  // ─── Conversation Relay ────────────────────────────────────────────────

  app.get("/relay", { websocket: true }, (socket, req) => {
    const token = (req.query as Record<string, string>).t;
    const session = new CallSession(
      { config, backend, model, summarizer: anthropic, telephony, events, log, secret, takePrepared },
      (msg) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
      },
      token,
      () => socket.close(),
    );
    socket.on("message", (data) => void session.handle(data.toString()));
    socket.on("close", () => void session.onClose());
    socket.on("error", (err) => log.warn({ err }, "relay socket error"));
  });

  registerDemoCaller(app, config, log, anthropic ?? null);

  // ─── Demo page API ─────────────────────────────────────────────────────

  app.post("/api/call-me", async (req, reply) => {
    const body = (req.body ?? {}) as { phone?: string; website?: string };
    if (body.website) return reply.code(400).send({ error: "invalid" }); // honeypot
    const check = guard.check(String(body.phone ?? ""), req.ip);
    if (!check.ok) return reply.code(400).send({ error: check.error });
    try {
      await telephony.callOut(check.e164, `${config.PUBLIC_URL}/voice/incoming?outbound=1`, `${config.PUBLIC_URL}/voice/status`);
      return { ok: true };
    } catch (error) {
      log.error({ err: error }, "outbound call failed");
      return reply.code(502).send({ error: "call_failed" });
    }
  });

  app.get("/api/info", async () => ({ phone: config.TWILIO_PHONE_NUMBER ?? null, backend: backend.kind }));

  app.get("/api/events", (req, reply) => {
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const write = (e: unknown) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    for (const e of events.history()) write(e);
    const off = events.subscribe(write);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 20_000);
    req.raw.on("close", () => {
      off();
      clearInterval(ping);
    });
  });

  // Demo checkout and booking pages (the YurtSpace backend links to YurtSpace's own pages).
  if (backend instanceof DemoBackend) {
    const page = (title: string, body: string) =>
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Jost:wght@300;400;500;600&display=swap"><link rel="stylesheet" href="/style.css"></head><body>` +
      `<header class="top"><a class="logo" href="/"><svg viewBox="4 8 56 56" aria-hidden="true"><path d="M6 31Q32 4 58 31Z" fill="currentColor"/><rect x="10" y="33" width="44" height="21" rx="2" fill="currentColor"/><rect x="27" y="38" width="10" height="16" rx="1.5" fill="#FFA9A1"/></svg><span>Yurtspace</span></a></header>` +
      `<main class="card narrow">${body}</main></body></html>`;
    app.get("/demo/deposit/:id", async (req, reply) => {
      const a = backend.appointment((req.params as { id: string }).id);
      if (!a) return reply.code(404).type("text/html").send(page("Not found", "<h1>Booking not found</h1>"));
      const done = a.status === "CONFIRMED";
      return reply
        .type("text/html")
        .send(
          page(
            "Deposit",
            `<p class="eyebrow">Luna Hair Studio</p><h1>${done ? "You're confirmed!" : "Hold your spot"}</h1><p>${a.description}</p>` +
              (done
                ? `<p>See you then.</p>`
                : `<p>Deposit: <strong>$${(a.depositCents / 100).toFixed(2)}</strong>, taken off your bill at the visit.</p><p class="note">Demo: no card is charged. In YurtSpace this is a Stripe checkout on the salon's own account.</p><form method="post" action="/demo/deposit/${a.id}"><button class="btn">Pay deposit (demo)</button></form>`),
          ),
        );
    });
    app.post("/demo/deposit/:id", async (req, reply) => {
      backend.confirmDeposit((req.params as { id: string }).id);
      return reply.redirect(`/demo/deposit/${(req.params as { id: string }).id}`, 303);
    });
    app.get("/demo/booking/:id", async (req, reply) => {
      const a = backend.appointment((req.params as { id: string }).id);
      if (!a) return reply.code(404).type("text/html").send(page("Not found", "<h1>Booking not found</h1>"));
      return reply.type("text/html").send(page("Your booking", `<p class="eyebrow">Luna Hair Studio</p><h1>${a.status === "CANCELLED" ? "Cancelled" : "You're booked"}</h1><p>${a.description}</p><p>Need to change it? Just call us back: the receptionist can move or cancel it.</p>`));
    });
  }

  return app;
}

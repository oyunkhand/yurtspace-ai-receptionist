import { timingSafeEqual } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import twilio from "twilio";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";

/*
 * A test caller for recording the demo video. A real phone call goes from a second Twilio number
 * to the receptionist. This side is a test persona ("Emma") played by Claude with a fixed list of
 * goals, spoken in an ElevenLabs voice through Conversation Relay, so it can answer whatever the
 * receptionist actually asks. The receptionist's side is the normal, unscripted product.
 * Off unless DEMO_CALLER_KEY is set.
 */

export const CALLER_PERSONA = `You are Emma, a customer phoning a hair and nail salon. This is a test call for a product demo video; play the customer naturally.
Work through these goals in order, one per turn, and react to what the receptionist actually said:
1. Ask if they have anything for a women's haircut next Tuesday afternoon.
2. When they offer Tuesday times (or ask anything), say that actually Wednesday afternoon would suit you better, and ask what they have then.
3. When they offer Wednesday times, pick the first time offered. Give your name, Emma, and say you don't need a text message.
4. If they ask you to confirm, say yes, please book it.
5. Once it is booked, switch to Spanish: ask if you can speak Spanish, and how much a gel manicure costs.
6. Then thank them in Spanish and say goodbye.
If they ask you a question, answer it before moving on. Never invent times they did not offer, and say times the way they did ("four thirty").
If their words look cut off, answer the part you understood; never comment on being cut off or repeat a request they already answered.
Speak like a real person on the phone: one or two short sentences, no lists, no emoji.
Start each reply with EN: or ES: for the language you speak in. Reply with just END after you have said goodbye and they have said goodbye too.`;

/** Quiet time to wait after the receptionist's last sound: short after a question, longer otherwise
 * (it may be looking something up after "one sec"). */
export const replyDelay = (heard: string) => (/[?¿]\s*$/.test(heard.trim()) ? 1200 : 3200);

/** "EN: Hi there" -> { lang: "en-US", text: "Hi there" }; END -> null. */
export function parseCallerReply(raw: string): { lang: "en-US" | "es-US"; text: string } | null {
  const t = raw.trim();
  if (!t || /^END\b/.test(t)) return null;
  const m = /^(EN|ES)\s*:\s*/i.exec(t);
  const text = (m ? t.slice(m[0].length) : t).trim();
  if (!text || text === "END") return null;
  const es = m ? m[1]!.toUpperCase() === "ES" : /[¿¡ñ]/.test(text);
  return { lang: es ? "es-US" : "en-US", text: text.replace(/\s*END$/, "") };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerDemoCaller(app: FastifyInstance<any, any, any, any>, config: Config, log: Logger, anthropic: Anthropic | null) {
  const key = config.DEMO_CALLER_KEY;
  if (!key || !anthropic) return;
  const ok = (req: FastifyRequest) => {
    const k = String((req.query as Record<string, string>).k ?? "");
    return k.length === key.length && timingSafeEqual(Buffer.from(k), Buffer.from(key));
  };

  app.post("/demo-caller/twiml", async (req, reply) => {
    if (!ok(req)) return reply.code(403).send("forbidden");
    const r = new twilio.twiml.VoiceResponse();
    const relay = r.connect().conversationRelay({
      url: `${config.PUBLIC_URL.replace(/^http/, "ws")}/demo-caller/relay?k=${encodeURIComponent(key)}`,
      language: "en-US",
      ttsProvider: "ElevenLabs",
      voice: config.DEMO_CALLER_VOICE,
      transcriptionProvider: config.TRANSCRIPTION_PROVIDER,
      speechModel: config.SPEECH_MODEL,
      interruptible: "none",
      partialPrompts: true,
    });
    for (const code of ["en-US", "es-US"]) relay.language({ code, ttsProvider: "ElevenLabs", voice: config.DEMO_CALLER_VOICE, transcriptionProvider: config.TRANSCRIPTION_PROVIDER, speechModel: "nova-3-general" });
    return reply.type("text/xml").send(r.toString());
  });

  app.get("/demo-caller/relay", { websocket: true }, (socket, req) => {
    if (!ok(req)) return socket.close();
    const history: Anthropic.MessageParam[] = [];
    let heard = "";
    let turns = 0;
    let gen = 0; // bumped whenever the receptionist makes a sound: a reply in progress is then dropped
    let timer: NodeJS.Timeout | undefined;
    const send = (m: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(m));
    const speak = async () => {
      if (!heard) return;
      const mine = ++gen;
      const said = heard;
      heard = "";
      history.push({ role: "user", content: said });
      try {
        const res = await anthropic.messages.create({ model: config.AI_MODEL, max_tokens: 200, system: CALLER_PERSONA, messages: history });
        if (mine !== gen) {
          // The receptionist kept talking: hear the rest first.
          history.pop();
          heard = `${said} ${heard}`.trim();
          return;
        }
        const raw = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
        history.push({ role: "assistant", content: raw || "END" });
        const line = ++turns > 10 ? null : parseCallerReply(raw);
        if (!line) return void send({ type: "end" });
        log.info({ line: line.text }, "demo caller speaks");
        send({ type: "text", token: line.text, last: true, lang: line.lang });
      } catch (err) {
        log.error({ err }, "demo caller failed");
        send({ type: "end" });
      }
    };
    socket.on("message", (data) => {
      let msg: { type?: string; voicePrompt?: string; last?: boolean };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type !== "prompt") return;
      // Partial prompts arrive while the receptionist is still talking: wait for real quiet.
      gen++;
      if (msg.last) heard = `${heard} ${msg.voicePrompt ?? ""}`.trim();
      clearTimeout(timer);
      if (heard) timer = setTimeout(() => void speak(), replyDelay(msg.last ? heard : `${heard} …`));
    });
    socket.on("close", () => clearTimeout(timer));
  });
}

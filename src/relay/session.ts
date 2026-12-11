import type Anthropic from "@anthropic-ai/sdk";
import { VoiceAgent, type ModelClient, type Speaker, type TurnResult } from "../agent/agent.js";
import { callContext, greeting, systemPrompt } from "../agent/prompt.js";
import { summarizeCall } from "../agent/summary.js";
import type { BookingBackend, CallLog, Language, SessionInfo, ToolOutcome } from "../backend/types.js";
import type { Config } from "../config.js";
import { maskPhone, type CallEvents } from "../events.js";
import type { Logger } from "../logger.js";
import type { Telephony } from "../twilio.js";
import { validRelayToken } from "../twilio.js";
import { incoming, LANG_CODES, type Handoff, type Outgoing } from "./protocol.js";

/*
 * One phone call over one Conversation Relay WebSocket. Turns caller speech into agent turns,
 * one at a time, handles barge-in, DTMF "0" for a person, language switches, the call time limit,
 * and after hang-up writes the call log and texts the owner a one-line summary.
 */

export type SessionDeps = {
  config: Config;
  backend: BookingBackend;
  model: ModelClient;
  summarizer: Pick<Anthropic, "messages"> | null;
  telephony: Telephony;
  events: CallEvents;
  log: Logger;
  secret: string;
  /** Session info looked up when the call came in (it also personalised the greeting). */
  takePrepared: (callSid: string) => (SessionInfo & { greeting: string; direction: "inbound" | "outbound" }) | undefined;
  now?: () => Date;
  /** How long to let the last words play before ending the session (tests pass 0). */
  speechMs?: (text: string) => number;
};

const FILLERS = { en: ["One sec.", "Let me check.", "One moment."], es: ["Un momento.", "Déjame revisar."] };

export class CallSession {
  private callSid = "";
  private callerPhone = "";
  private clientId: string | null = null;
  private info: SessionInfo | null = null;
  private agent: VoiceAgent | null = null;
  private language: Language = "en";
  private direction: "inbound" | "outbound" = "inbound";
  private queue: Promise<void> = Promise.resolve();
  private ended = false;
  private closed = false;
  private readonly startedAt: Date;
  private readonly transcript: CallLog["transcript"] = [];
  private readonly actions: string[] = [];
  private bookings = 0;
  private outcome: CallLog["outcome"] = "info";
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly deps: SessionDeps,
    private readonly send: (msg: Outgoing) => void,
    private readonly token: string | undefined,
    private readonly close: () => void,
  ) {
    this.startedAt = deps.now?.() ?? new Date();
  }

  async handle(raw: string) {
    let parsed;
    try {
      parsed = incoming.safeParse(JSON.parse(raw));
    } catch {
      return;
    }
    if (!parsed.success) return; // unknown message types are fine to ignore
    const msg = parsed.data;
    switch (msg.type) {
      case "setup":
        return this.setup(msg.callSid, msg.from, msg.customParameters);
      case "prompt":
        if (!msg.last || !msg.voicePrompt.trim()) return;
        return this.enqueue(msg.voicePrompt.trim());
      case "interrupt":
        this.agent?.interrupt(msg.utteranceUntilInterrupt);
        if (this.transcript.at(-1)?.role === "agent" && msg.utteranceUntilInterrupt) this.transcript.at(-1)!.text = `${msg.utteranceUntilInterrupt}—`;
        this.deps.events.emit({ type: "agent", callSid: this.callSid, text: msg.utteranceUntilInterrupt, interrupted: true });
        return;
      case "dtmf":
        if (msg.digit === "0") {
          this.say(this.language === "es" ? "Claro, le comunico con el equipo." : "Sure, connecting you with the team now.");
          return this.finish({ kind: "transfer", summary: "The caller pressed 0 to reach a person." });
        }
        return;
      case "error":
        this.deps.log.warn({ callSid: this.callSid, description: msg.description }, "conversation relay error");
        return;
    }
  }

  private async setup(callSid: string, from: string, params: Record<string, string>) {
    if (this.agent) return;
    if (!validRelayToken(this.deps.secret, callSid, this.token)) {
      this.deps.log.warn({ callSid }, "relay token mismatch: closing");
      this.close();
      return;
    }
    this.callSid = callSid;
    const prepared = this.deps.takePrepared(callSid);
    this.direction = prepared?.direction ?? (params.direction === "outbound" ? "outbound" : "inbound");
    // Outbound demo calls: the "from" Twilio reports is our own number; the person is "to".
    this.callerPhone = params.caller ?? from;
    try {
      this.info = prepared ?? (await this.deps.backend.startSession({ callSid, callerPhone: this.callerPhone }));
    } catch (error) {
      this.deps.log.error({ err: error, callSid }, "backend session failed");
      this.say("Sorry, our booking system isn't reachable right now. Let me connect you with the team.");
      return this.finish({ kind: "transfer", summary: "The AI receptionist couldn't reach the booking system." });
    }
    this.clientId = this.info.caller.clientId;
    const hello = prepared?.greeting ?? greeting({ ...this.info, direction: this.direction });
    const { config } = this.deps;
    this.agent = new VoiceAgent({
      model: this.deps.model,
      modelId: config.AI_MODEL,
      effort: config.AI_EFFORT,
      thinking: config.AI_THINKING,
      system: systemPrompt(this.info.business),
      runBackendTool: (name, input) => this.runBackendTool(name, input),
      onLanguage: (l) => this.switchLanguage(l),
      onToolEvent: (e) => this.deps.events.emit({ type: "tool", callSid, ...e }),
      filler: () => {
        const list = FILLERS[this.language];
        return list[Math.floor(Math.random() * list.length)]!;
      },
    });
    this.agent.start(callContext({ business: this.info.business, caller: this.info.caller, direction: this.direction, language: this.language, now: this.deps.now?.() }), hello);
    this.transcript.push({ role: "agent", text: hello });
    this.deps.events.emit({ type: "call_started", callSid, caller: maskPhone(this.callerPhone), known: Boolean(this.clientId), direction: this.direction });
    this.deps.events.emit({ type: "agent", callSid, text: hello, interrupted: false });
    this.timer = setTimeout(() => {
      this.say(this.language === "es" ? "Lo siento, llegamos al límite de tiempo de la llamada. ¡Gracias por llamar!" : "I'm sorry, we've reached the time limit for this call. Thanks for calling!");
      void this.finish({ kind: "end" });
    }, config.MAX_CALL_SECONDS * 1000);
  }

  /** Caller turns run one after another; a new utterance cuts a reply that is still generating. */
  private enqueue(text: string) {
    if (!this.agent || this.ended) return;
    if (this.agent.busy) this.agent.interrupt("");
    this.transcript.push({ role: "caller", text });
    this.deps.events.emit({ type: "caller", callSid: this.callSid, text });
    this.queue = this.queue.then(() => this.turn(text)).catch((error) => this.deps.log.error({ err: error, callSid: this.callSid }, "turn failed"));
    return this.queue;
  }

  private speaker(): Speaker {
    return {
      token: (t) => this.send({ type: "text", token: t, last: false, lang: LANG_CODES[this.language] }),
      endTurn: () => this.send({ type: "text", token: "", last: true }),
    };
  }

  private say(text: string) {
    this.send({ type: "text", token: text, last: true, lang: LANG_CODES[this.language] });
    this.transcript.push({ role: "agent", text });
    this.deps.events.emit({ type: "agent", callSid: this.callSid, text, interrupted: false });
  }

  private async turn(text: string) {
    if (!this.agent || this.ended) return;
    let result: TurnResult;
    try {
      result = await this.agent.respond(text, this.speaker());
    } catch (error) {
      this.deps.log.error({ err: error, callSid: this.callSid }, "model call failed");
      this.say(this.language === "es" ? "Perdón, tengo un problema técnico. Le comunico con el equipo." : "Sorry, I'm having a technical problem. Let me connect you with the team.");
      return this.finish({ kind: "transfer", summary: "The AI receptionist hit a technical error mid-call." });
    }
    if (result.spoken) {
      this.transcript.push({ role: "agent", text: result.spoken });
      this.deps.events.emit({ type: "agent", callSid: this.callSid, text: result.spoken, interrupted: result.status === "interrupted" });
    }
    if (result.action) await this.finish(result.action, result.spoken);
  }

  private async runBackendTool(name: string, input: unknown) {
    const outcome: ToolOutcome = await this.deps.backend.runTool({ callSid: this.callSid, callerPhone: this.callerPhone, clientId: this.clientId, name, input });
    if (outcome.clientId) this.clientId = outcome.clientId;
    if (!outcome.isError) {
      if (outcome.booked) {
        this.bookings++;
        this.outcome = "booked";
        this.actions.push(`Booked: ${outcome.booked.summary}`);
      } else if (name === "reschedule_appointment") {
        if (this.outcome === "info") this.outcome = "rescheduled";
        this.actions.push(`Rescheduled: ${JSON.stringify(outcome.result)}`);
      } else if (name === "cancel_appointment") {
        if (this.outcome === "info") this.outcome = "cancelled";
        this.actions.push(`Cancelled: ${JSON.stringify(outcome.result)}`);
      }
    }
    if (outcome.textLink && this.deps.config.SMS_ENABLED) void this.textLink(outcome.textLink, outcome.booked?.summary);
    return { result: outcome.result, isError: outcome.isError };
  }

  private async textLink(link: NonNullable<ToolOutcome["textLink"]>, summary?: string) {
    const name = this.info?.business.name ?? "Your salon";
    const es = this.language === "es";
    const body =
      link.reason === "payment"
        ? es
          ? `${name}: para confirmar ${summary ?? "su cita"}, pague el depósito aquí: ${link.url}`
          : `${name}: to confirm ${summary ?? "your appointment"}, pay the deposit here: ${link.url}`
        : es
          ? `${name}: ¡listo! ${summary ?? ""}. Ver o cambiar: ${link.url}`
          : `${name}: you're booked! ${summary ?? ""}. View or change: ${link.url}`;
    try {
      await this.deps.telephony.sendSms(this.callerPhone, body);
      this.deps.events.emit({ type: "sms", callSid: this.callSid, reason: link.reason });
    } catch (error) {
      this.deps.log.error({ err: error, callSid: this.callSid }, "texting the caller failed");
    }
  }

  private switchLanguage(language: Language) {
    if (language === this.language) return;
    this.language = language;
    this.send({ type: "language", ttsLanguage: LANG_CODES[language], transcriptionLanguage: LANG_CODES[language] });
    this.deps.events.emit({ type: "language", callSid: this.callSid, language });
  }

  /** Ends the session after the last words have had time to play, handing the call back to TwiML. */
  private async finish(action: { kind: "end" } | { kind: "transfer"; summary: string }, lastWords = "") {
    if (this.ended) return;
    this.ended = true;
    if (action.kind === "transfer") {
      this.outcome = this.deps.config.OWNER_PHONE ? "transferred" : "message";
      this.actions.push(`Transfer requested: ${action.summary}`);
    }
    // Roughly how long the goodbye takes to say, so the end doesn't cut it off.
    const ms = this.deps.speechMs ? this.deps.speechMs(lastWords) : Math.min(8000, Math.max(1200, lastWords.length * 70));
    await new Promise((r) => setTimeout(r, ms));
    const handoff: Handoff = action.kind === "transfer" ? { reason: "transfer", summary: action.summary, callerPhone: this.callerPhone } : { reason: "end" };
    this.send({ type: "end", handoffData: JSON.stringify(handoff) });
  }

  /** The WebSocket closed: the caller hung up or the session ended. Log and notify once. */
  async onClose() {
    if (this.closed || !this.info) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    const endedAt = this.deps.now?.() ?? new Date();
    let summary = this.actions.join(" ") || "Caller asked questions; no booking changes.";
    if (this.deps.summarizer && this.transcript.some((t) => t.role === "caller")) {
      try {
        summary = await summarizeCall(this.deps.summarizer, this.deps.config.AI_MODEL, { business: this.info.business.name, transcript: this.transcript, events: this.actions });
      } catch (error) {
        this.deps.log.warn({ err: error }, "call summary failed; using the action list");
      }
    }
    const seconds = Math.round((endedAt.getTime() - this.startedAt.getTime()) / 1000);
    this.deps.events.emit({ type: "call_ended", callSid: this.callSid, outcome: this.outcome, summary, seconds });
    const log: CallLog = {
      callSid: this.callSid,
      callerPhone: this.callerPhone,
      clientId: this.clientId,
      startedAt: this.startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      outcome: this.outcome,
      summary,
      bookings: this.bookings,
      transcript: this.transcript,
    };
    await this.deps.backend.logCall(log).catch((error) => this.deps.log.error({ err: error }, "call log failed"));
    const { OWNER_PHONE, OWNER_SMS_SUMMARY } = this.deps.config;
    if (OWNER_PHONE && OWNER_SMS_SUMMARY && this.deps.config.SMS_ENABLED && this.direction === "inbound") {
      const icon = { booked: "✅", rescheduled: "🔁", cancelled: "❌", transferred: "📞", message: "📝", info: "ℹ️" }[this.outcome];
      await this.deps.telephony.sendSms(OWNER_PHONE, `${icon} AI receptionist (${maskPhone(this.callerPhone)}, ${seconds}s): ${summary}`).catch(() => undefined);
    }
    this.deps.log.info({ callSid: this.callSid, outcome: this.outcome, seconds, usage: this.agent?.usage }, "call ended");
  }
}

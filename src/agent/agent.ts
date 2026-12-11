import Anthropic from "@anthropic-ai/sdk";
import { CALL_TOOLS, isCallTool, TOOLS } from "./tools.js";

/*
 * One caller's conversation with Claude. Each caller turn streams Claude's reply token by token
 * to the speaker (Conversation Relay turns it into speech as it arrives), runs any tools Claude
 * asks for, and loops until Claude has answered in words.
 *
 * Interruptions: when the caller talks over the agent, the turn in flight is aborted and the
 * history keeps only what the caller actually heard (Conversation Relay reports it), so Claude
 * never assumes the caller heard a sentence they cut off. A tool that already started (a booking)
 * always finishes: an interruption never leaves a half-made booking.
 */

export const MAX_STEPS = 6;

export type ModelParams = Anthropic.MessageStreamParams;
export type ModelClient = {
  stream(params: ModelParams, signal: AbortSignal, onText: (delta: string) => void): Promise<Anthropic.Message>;
};

export function anthropicModel(client: Anthropic = new Anthropic()): ModelClient {
  return {
    async stream(params, signal, onText) {
      const stream = client.messages.stream(params, { signal });
      stream.on("text", onText);
      return stream.finalMessage();
    },
  };
}

export type Speaker = {
  /** A piece of the reply, spoken as soon as Conversation Relay has enough of it. */
  token(text: string): void;
  /** The reply is complete (or paused for a tool). */
  endTurn(): void;
};

export type ToolRun = { result: unknown; isError?: boolean };
export type CallAction = { kind: "end" } | { kind: "transfer"; summary: string };

export type AgentOptions = {
  model: ModelClient;
  modelId: string;
  effort: "low" | "medium" | "high";
  /** Skip thinking for the fastest first word (Haiku 5.5 allows it at effort high or below). */
  thinking?: "adaptive" | "off";
  system: Anthropic.TextBlockParam[];
  /** Runs a booking tool in the backend. */
  runBackendTool: (name: string, input: unknown) => Promise<ToolRun>;
  /** Runs a call-control tool (language switch). Ends/transfers are returned to the session. */
  onLanguage: (language: "en" | "es") => void;
  onToolEvent?: (e: { name: string; input: unknown; result: unknown; isError: boolean; ms: number }) => void;
  /** Spoken when a lookup starts and Claude said nothing first. */
  filler?: () => string;
};

export type TurnResult = { status: "done" | "interrupted"; spoken: string; action?: CallAction };

/** Speech engines read symbols aloud or choke on them; Claude rarely sends them, but be sure. */
export const speakable = (s: string) => s.replace(/[*#`_~]|\[|\]/g, "");

export class VoiceAgent {
  readonly messages: Anthropic.MessageParam[] = [];
  private controller: AbortController | null = null;
  private heard: string | null = null;
  usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  constructor(private readonly opts: AgentOptions) {}

  /** Seeds the conversation: per-call context, then the greeting the caller already heard. */
  start(context: string, greeting: string) {
    this.messages.push({ role: "user", content: [{ type: "text", text: `<call_context>\n${context}\n</call_context>\n(The call has connected.)` }] });
    this.messages.push({ role: "assistant", content: [{ type: "text", text: greeting }] });
  }

  get busy() {
    return this.controller !== null;
  }

  private pushUser(blocks: Anthropic.ContentBlockParam[]) {
    const last = this.messages.at(-1);
    if (last?.role === "user") {
      last.content = [...(typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content), ...blocks];
    } else {
      this.messages.push({ role: "user", content: blocks });
    }
  }

  /**
   * The caller talked over the agent. `heard` is what they heard of the reply before cutting in.
   * Aborts the turn in flight, or trims the last reply when it already finished generating.
   */
  interrupt(heard: string) {
    if (this.controller) {
      this.heard = heard;
      this.controller.abort();
      return;
    }
    const last = this.messages.at(-1);
    if (last?.role !== "assistant" || typeof last.content === "string") return;
    if (last.content.some((b) => b.type === "tool_use")) return;
    const kept = last.content.filter((b) => b.type !== "text");
    last.content = [...kept, { type: "text", text: `${heard.trim() || "…"}—` }];
  }

  /** Answers one caller utterance. Never throws for model refusals; API errors propagate. */
  async respond(callerText: string, speaker: Speaker): Promise<TurnResult> {
    this.pushUser([{ type: "text", text: callerText }]);
    let spokenTotal = "";

    for (let step = 0; step < MAX_STEPS; step++) {
      const controller = new AbortController();
      this.controller = controller;
      this.heard = null;
      let spoken = "";
      let message: Anthropic.Message;
      try {
        message = await this.opts.model.stream(
          {
            model: this.opts.modelId,
            max_tokens: 4096,
            system: this.opts.system,
            tools: TOOLS,
            messages: this.messages,
            output_config: { effort: this.opts.effort },
            ...(this.opts.thinking === "off" ? { thinking: { type: "disabled" as const } } : {}),
          },
          controller.signal,
          (delta) => {
            const clean = speakable(delta);
            if (!clean || controller.signal.aborted) return;
            spoken += clean;
            speaker.token(clean);
          },
        );
      } catch (error) {
        this.controller = null;
        if (controller.signal.aborted) {
          const heard = (this.heard ?? spoken).trim();
          if (heard) this.messages.push({ role: "assistant", content: [{ type: "text", text: `${heard}—` }] });
          return { status: "interrupted", spoken: joinSpoken(spokenTotal, heard) };
        }
        throw error;
      }
      this.track(message.usage);
      spokenTotal = joinSpoken(spokenTotal, spoken);

      if (message.stop_reason === "refusal") {
        this.controller = null;
        const line = "I'm sorry, I can't help with that one myself. Let me connect you with someone from the team.";
        speaker.token(line);
        speaker.endTurn();
        return { status: "done", spoken: joinSpoken(spokenTotal, line), action: { kind: "transfer", summary: "The caller asked something the AI receptionist couldn't answer." } };
      }

      this.messages.push({ role: "assistant", content: message.content });
      const calls = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (message.stop_reason !== "tool_use" || !calls.length) {
        this.controller = null;
        speaker.endTurn();
        return { status: "done", spoken: spokenTotal };
      }

      // Flush what was said ("One sec, let me check.") before waiting on the tool.
      if (spoken) speaker.endTurn();
      else if (calls.some((c) => !isCallTool(c.name)) && this.opts.filler) {
        const f = this.opts.filler();
        speaker.token(f);
        speaker.endTurn();
        spokenTotal = joinSpoken(spokenTotal, f);
      }

      let action: CallAction | undefined;
      const results = await Promise.all(
        calls.map(async (call): Promise<Anthropic.ToolResultBlockParam> => {
          const started = Date.now();
          let run: ToolRun;
          if (isCallTool(call.name)) {
            const parsed = CALL_TOOLS[call.name].safeParse(call.input);
            if (!parsed.success) run = { result: { error: parsed.error.message }, isError: true };
            else if (call.name === "switch_language") {
              this.opts.onLanguage((parsed.data as { language: "en" | "es" }).language);
              run = { result: { ok: true, note: "Voice and speech recognition switched. Continue in that language." } };
            } else if (call.name === "transfer_to_staff") {
              action = { kind: "transfer", summary: (parsed.data as { summary: string }).summary };
              run = { result: { ok: true } };
            } else {
              action ??= { kind: "end" };
              run = { result: { ok: true } };
            }
          } else {
            try {
              run = await this.opts.runBackendTool(call.name, call.input);
            } catch (error) {
              run = { result: { error: "booking_system_unavailable", note: "Apologize and offer to transfer to the team or take a message." }, isError: true };
              this.opts.onToolEvent?.({ name: call.name, input: call.input, result: String(error), isError: true, ms: Date.now() - started });
            }
          }
          this.opts.onToolEvent?.({ name: call.name, input: call.input, result: run.result, isError: Boolean(run.isError), ms: Date.now() - started });
          return { type: "tool_result", tool_use_id: call.id, content: JSON.stringify(run.result), ...(run.isError ? { is_error: true } : {}) };
        }),
      );
      this.pushUser(results);
      this.controller = null;

      if (action) return { status: "done", spoken: spokenTotal, action };
      if (controller.signal.aborted) return { status: "interrupted", spoken: spokenTotal };
    }

    this.controller = null;
    const line = "Sorry, this is taking me longer than it should. Let me connect you with the team.";
    speaker.token(line);
    speaker.endTurn();
    return { status: "done", spoken: joinSpoken(spokenTotal, line), action: { kind: "transfer", summary: "The AI receptionist needed too many steps for this request." } };
  }

  private track(u: Anthropic.Usage) {
    this.usage.inputTokens += u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    this.usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    this.usage.outputTokens += u.output_tokens;
  }
}

/**
 * Pre-warms the prompt cache while the phone rings: a max_tokens 0 request with the same tools,
 * system and settings writes the cached prefix (and opens the connection), so the caller's first
 * question doesn't pay the cold start. Skipped when the same prefix was warmed in the last
 * 4 minutes: real calls keep it warm then (the cache lives 5 minutes).
 */
/** Joins separately spoken pieces ("One sec." + "For Tuesday…") into one readable transcript line. */
const joinSpoken = (a: string, b: string) => (!a || !b || /\s$/.test(a) || /^\s/.test(b) ? a + b : `${a} ${b}`);

const warmedAt = new Map<string, number>();
export async function prewarm(client: Pick<Anthropic, "messages">, opts: { key: string; modelId: string; effort: AgentOptions["effort"]; thinking?: AgentOptions["thinking"]; system: Anthropic.TextBlockParam[] }) {
  const last = warmedAt.get(opts.key) ?? 0;
  if (Date.now() - last < 4 * 60_000) return false;
  warmedAt.set(opts.key, Date.now());
  await client.messages.create({
    model: opts.modelId,
    max_tokens: 0,
    system: opts.system,
    tools: TOOLS,
    output_config: { effort: opts.effort },
    ...(opts.thinking === "off" ? { thinking: { type: "disabled" as const } } : {}),
    messages: [{ role: "user", content: "(call connecting)" }],
  });
  return true;
}

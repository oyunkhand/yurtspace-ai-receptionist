import { z } from "zod";

/*
 * Conversation Relay WebSocket messages (https://www.twilio.com/docs/voice/conversationrelay/websocket-messages).
 * Twilio handles speech-to-text, text-to-speech, turn-taking and barge-in; this app only exchanges
 * text with it.
 */

export const incoming = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("setup"),
    sessionId: z.string(),
    callSid: z.string(),
    from: z.string().optional().default(""),
    to: z.string().optional().default(""),
    direction: z.string().optional(),
    customParameters: z.record(z.string(), z.string()).optional().default({}),
  }),
  z.object({ type: z.literal("prompt"), voicePrompt: z.string(), lang: z.string().optional(), last: z.boolean().optional().default(true) }),
  z.object({ type: z.literal("interrupt"), utteranceUntilInterrupt: z.string().optional().default(""), durationUntilInterruptMs: z.number().optional() }),
  z.object({ type: z.literal("dtmf"), digit: z.string() }),
  z.object({ type: z.literal("info"), name: z.string().optional(), value: z.unknown().optional() }),
  z.object({ type: z.literal("error"), description: z.string().optional().default("") }),
]);

export type Incoming = z.infer<typeof incoming>;

export type Outgoing =
  | { type: "text"; token: string; last: boolean; lang?: string; interruptible?: boolean; preemptible?: boolean }
  | { type: "language"; ttsLanguage: string; transcriptionLanguage: string }
  | { type: "end"; handoffData: string };

/** Handoff data carried back to the <Connect action> webhook when the agent ends the session. */
export type Handoff = { reason: "end" } | { reason: "transfer"; summary: string; callerPhone: string };

export const LANG_CODES = { en: "en-US", es: "es-US" } as const;

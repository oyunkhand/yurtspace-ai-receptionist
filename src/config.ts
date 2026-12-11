import { z } from "zod";

/*
 * Every setting comes from the environment (see .env.example). Parsed once at boot so a missing
 * or malformed value stops the server with a clear message instead of failing mid-call.
 */

const blank = (v: unknown) => (v === "" ? undefined : v);
const opt = z.preprocess(blank, z.string().optional());
const e164 = z.preprocess(blank, z.string().regex(/^\+[1-9]\d{6,14}$/, "must be E.164, e.g. +15125550123").optional());
const bool = (def: boolean) => z.preprocess((v) => (v === undefined || v === "" ? def : v === "true" || v === "1"), z.boolean());

const schema = z
  .object({
    PORT: z.coerce.number().int().default(8080),
    /** The public https origin Twilio reaches (an ngrok tunnel locally). */
    PUBLIC_URL: z.preprocess(blank, z.url().default("http://localhost:8080")),
    LOG_LEVEL: z.string().default("info"),

    TWILIO_ACCOUNT_SID: opt,
    TWILIO_AUTH_TOKEN: opt,
    /** The number callers dial; also the caller ID for outbound demo calls and texts. */
    TWILIO_PHONE_NUMBER: e164,
    /** Reject webhooks without a valid X-Twilio-Signature. Turn off only for local curl tests. */
    VALIDATE_TWILIO_SIGNATURE: bool(true),

    /** Claude model. YurtSpace runs its receptionist on Haiku 5.5: fast and low-cost. */
    AI_MODEL: z.string().default("claude-haiku-5-5"),
    AI_EFFORT: z.enum(["low", "medium", "high"]).default("low"),
    /** off = no thinking: the fastest first word on the phone. adaptive = Claude decides. */
    AI_THINKING: z.enum(["adaptive", "off"]).default("off"),

    /** demo: a built-in sample salon. yurtspace: a real business on YurtSpace. */
    BACKEND: z.enum(["demo", "yurtspace"]).default("demo"),
    YURTSPACE_URL: opt,
    YURTSPACE_VOICE_SECRET: opt,
    /** The YurtSpace business this number answers for. */
    BUSINESS_SLUG: z.string().default("luna-hair-studio"),

    /** Where "talk to a person" goes, and who gets the after-call summary text. */
    OWNER_PHONE: e164,
    OWNER_SMS_SUMMARY: bool(true),
    /** Text messages (deposit links, confirmations, owner summaries). Off until the number is
     * registered for A2P 10DLC: the receptionist then never offers a text and asks for no deposit. */
    SMS_ENABLED: bool(true),

    TTS_PROVIDER: z.string().default("Google"),
    VOICE_EN: z.string().default("en-US-Chirp3-HD-Aoede"),
    VOICE_ES: z.string().default("es-US-Chirp3-HD-Aoede"),
    TRANSCRIPTION_PROVIDER: z.string().default("Deepgram"),
    SPEECH_MODEL: z.string().default("nova-3-general"),

    /** Hard stop for one call, against runaway cost. */
    MAX_CALL_SECONDS: z.coerce.number().int().min(60).default(600),
    /** "Call me" demo: allowed destination countries and daily caps. */
    CALL_ME_COUNTRIES: z.string().default("US,CA"),
    CALL_ME_PER_NUMBER_PER_DAY: z.coerce.number().int().default(3),
    CALL_ME_TOTAL_PER_DAY: z.coerce.number().int().default(60),
    /** Secret for signing the per-call WebSocket token. Random per boot when unset. */
    SESSION_SECRET: opt,

    /** Scripted caller for recording the demo video (src/demo/caller.ts). Off when unset. */
    DEMO_CALLER_KEY: opt,
    /** ElevenLabs voice the scripted caller speaks with (through Conversation Relay). */
    DEMO_CALLER_VOICE: z.string().default("cgSgspJ2msm6clMCkdW9"),
    /** The second Twilio number the scripted call comes from. */
    DEMO_CALLER_NUMBER: e164,
  })
  .superRefine((env, ctx) => {
    if (env.BACKEND === "yurtspace" && (!env.YURTSPACE_URL || !env.YURTSPACE_VOICE_SECRET)) {
      ctx.addIssue({ code: "custom", path: ["YURTSPACE_URL"], message: "BACKEND=yurtspace needs YURTSPACE_URL and YURTSPACE_VOICE_SECRET" });
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${lines}`);
  }
  return parsed.data;
}

export const twilioConfigured = (c: Config) => Boolean(c.TWILIO_ACCOUNT_SID && c.TWILIO_AUTH_TOKEN && c.TWILIO_PHONE_NUMBER);

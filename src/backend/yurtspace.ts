import { z } from "zod";
import type { BookingBackend, CallLog, SessionInfo, ToolCall, ToolOutcome } from "./types.js";

/*
 * A real business on YurtSpace. YurtSpace exposes three endpoints for its voice service, guarded
 * by a shared secret (Authorization: Bearer YURTSPACE_VOICE_SECRET):
 *   POST /api/voice/session  { slug, callSid, callerPhone }            -> SessionInfo
 *   POST /api/voice/tool     { slug, callSid, callerPhone, clientId, name, input } -> ToolOutcome
 *   POST /api/voice/call     { slug, ...CallLog }                       -> { ok }
 * The tools run YurtSpace's own booking code (availability, overlap locks, deposits through
 * Stripe Connect, the cancellation window), the same code its online booking page and chat
 * receptionist use, so a phone booking lands in the salon's calendar like any other.
 */

const sessionSchema = z.object({
  business: z.object({ slug: z.string(), name: z.string(), timezone: z.string(), knowledge: z.string(), instructions: z.string() }),
  caller: z.object({ clientId: z.string().nullable(), firstName: z.string().nullable(), context: z.string() }),
});

const outcomeSchema = z.object({
  result: z.unknown(),
  isError: z.boolean().optional(),
  booked: z.object({ appointmentId: z.string(), summary: z.string(), priceCents: z.number().optional() }).optional(),
  clientId: z.string().optional(),
  textLink: z.object({ url: z.url(), reason: z.enum(["payment", "manage"]) }).optional(),
});

export class YurtSpaceBackend implements BookingBackend {
  readonly kind = "yurtspace" as const;

  constructor(
    private readonly opts: { baseUrl: string; secret: string; slug: string; fetch?: typeof fetch; timeoutMs?: number },
  ) {}

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const res = await (this.opts.fetch ?? fetch)(new URL(path, this.opts.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.opts.secret}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 8000),
    });
    if (!res.ok) throw new Error(`YurtSpace ${path} answered ${res.status}`);
    return schema.parse(await res.json());
  }

  startSession(input: { callSid: string; callerPhone: string }): Promise<SessionInfo> {
    return this.post("/api/voice/session", { slug: this.opts.slug, ...input }, sessionSchema);
  }

  runTool(call: ToolCall): Promise<ToolOutcome> {
    return this.post("/api/voice/tool", { slug: this.opts.slug, ...call }, outcomeSchema);
  }

  async logCall(log: CallLog) {
    await this.post("/api/voice/call", { slug: this.opts.slug, ...log }, z.object({ ok: z.boolean() }));
  }
}

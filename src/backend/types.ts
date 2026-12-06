/*
 * The booking system the receptionist works for. Two implementations share this contract:
 *   - DemoBackend: a sample salon kept in memory, so anyone can call the hackathon number.
 *   - YurtSpaceBackend: a real business on YurtSpace, through its /api/voice endpoints, which
 *     reuse the same availability and booking rules as YurtSpace's online booking page.
 * Tool names and inputs are identical in both, so the agent never knows which one it talks to.
 */

export type Language = "en" | "es";

export type BusinessInfo = {
  slug: string;
  name: string;
  timezone: string;
  /** Plain-text facts for the system prompt: hours, team, services with ids and prices, rules. */
  knowledge: string;
  /** The owner's own instructions for the receptionist (tone, upsells, policies). */
  instructions: string;
};

export type CallerInfo = {
  /** The business's client record for this phone number, when there is one. */
  clientId: string | null;
  firstName: string | null;
  /** Upcoming appointments (with ids) and recent history, as text for the prompt. */
  context: string;
};

export type SessionInfo = { business: BusinessInfo; caller: CallerInfo };

export type ToolCall = { callSid: string; callerPhone: string; clientId: string | null; name: string; input: unknown };

export type ToolOutcome = {
  /** Short JSON the model reads. */
  result: unknown;
  isError?: boolean;
  /** An appointment was created (counts toward the call outcome). */
  booked?: { appointmentId: string; summary: string; priceCents?: number };
  /** The client record the call is now linked to (created when a new caller books). */
  clientId?: string;
  /** A link to text the caller (deposit / prepayment checkout, manage booking). */
  textLink?: { url: string; reason: "payment" | "manage" };
};

export type CallLog = {
  callSid: string;
  callerPhone: string;
  clientId: string | null;
  startedAt: string;
  endedAt: string;
  outcome: "booked" | "rescheduled" | "cancelled" | "transferred" | "message" | "info";
  summary: string;
  bookings: number;
  transcript: { role: "caller" | "agent"; text: string }[];
};

export interface BookingBackend {
  readonly kind: "demo" | "yurtspace";
  startSession(input: { callSid: string; callerPhone: string }): Promise<SessionInfo>;
  runTool(call: ToolCall): Promise<ToolOutcome>;
  logCall(log: CallLog): Promise<void>;
}

/** The booking tools every backend implements (the agent adds call-control tools of its own). */
export const BACKEND_TOOLS = ["find_available_times", "book_appointment", "cancel_appointment", "reschedule_appointment"] as const;

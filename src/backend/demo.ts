import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { addDays, atLocal, dayOfWeek, isDate, isTime, localDate, localTime, minutesToTime, spokenDate, spokenTime, timeToMinutes } from "../time.js";
import type { BookingBackend, CallLog, CallerInfo, SessionInfo, ToolCall, ToolOutcome } from "./types.js";

/*
 * A sample salon that behaves like a YurtSpace business: opening hours, a team, a service menu,
 * existing bookings, a deposit rule for long services and a 24-hour cancellation window. Anyone
 * can call the hackathon number and book, move or cancel here. Callers are remembered by phone
 * number (kept in data/demo-state.json), so a second call starts with "welcome back".
 */

const TZ = "America/Chicago";
const SLOT_STEP_MIN = 15;
const MIN_LEAD_MIN = 60;
const MAX_ADVANCE_DAYS = 60;
const CANCEL_WINDOW_H = 24;
/** Services at or above this price need a 20% deposit: YurtSpace's no-show protection. */
const DEPOSIT_FROM_CENTS = 10_000;
const DEPOSIT_PCT = 20;

type Staff = { id: string; name: string; title: string };
type Service = { id: string; name: string; category: string; durationMin: number; priceCents: number; staffIds: string[]; description?: string };
type Appointment = {
  id: string;
  clientId: string;
  serviceIds: string[];
  staffId: string;
  startsAt: string;
  endsAt: string;
  status: "CONFIRMED" | "PENDING_DEPOSIT" | "CANCELLED";
  bookedByAi: boolean;
};
type Client = { id: string; firstName: string; lastName: string | null; phone: string };

const STAFF: Staff[] = [
  { id: "st_maya", name: "Maya", title: "Senior stylist" },
  { id: "st_sofia", name: "Sofia", title: "Color specialist" },
  { id: "st_diego", name: "Diego", title: "Barber" },
  { id: "st_ana", name: "Ana", title: "Nail artist" },
];

const SERVICES: Service[] = [
  { id: "sv_cut_w", name: "Women's haircut", category: "Hair", durationMin: 60, priceCents: 6500, staffIds: ["st_maya", "st_sofia"], description: "Consultation, wash, cut and style." },
  { id: "sv_cut_m", name: "Men's haircut", category: "Hair", durationMin: 30, priceCents: 3500, staffIds: ["st_diego", "st_maya"] },
  { id: "sv_beard", name: "Beard trim", category: "Barber", durationMin: 20, priceCents: 2000, staffIds: ["st_diego"] },
  { id: "sv_blowout", name: "Blowout", category: "Hair", durationMin: 45, priceCents: 4500, staffIds: ["st_maya", "st_sofia"] },
  { id: "sv_color", name: "Root color", category: "Color", durationMin: 90, priceCents: 9500, staffIds: ["st_sofia"] },
  { id: "sv_balayage", name: "Balayage", category: "Color", durationMin: 150, priceCents: 22000, staffIds: ["st_sofia"], description: "Hand-painted highlights, toner and style." },
  { id: "sv_gel", name: "Gel manicure", category: "Nails", durationMin: 45, priceCents: 4000, staffIds: ["st_ana"] },
  { id: "sv_pedi", name: "Spa pedicure", category: "Nails", durationMin: 60, priceCents: 5500, staffIds: ["st_ana"] },
];

/** Opening hours per weekday (0 = Sunday), minutes from midnight. Monday closed. */
const HOURS: ([number, number] | null)[] = [[600, 960], null, [540, 1140], [540, 1140], [540, 1200], [540, 1200], [540, 1080]];

type State = { clients: Client[]; appointments: Appointment[]; calls: CallLog[] };

const money = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

/** Deterministic 0..1 from a string, so the seeded calendar looks the same on every boot. */
function hash01(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

const ids = z.array(z.string().min(1).max(64)).min(1).max(5);
const date = z.string().refine(isDate, "date must be YYYY-MM-DD");
const time = z.string().refine(isTime, "time must be HH:mm (24h)");
export const toolSchemas = {
  find_available_times: z.object({ service_ids: ids, date, staff_id: z.string().nullable() }),
  book_appointment: z.object({
    service_ids: ids,
    staff_id: z.string().nullable(),
    date,
    time,
    first_name: z.string().trim().min(1).max(80),
    last_name: z.string().trim().max(80).nullable(),
    text_confirmation: z.boolean(),
  }),
  cancel_appointment: z.object({ appointment_id: z.string().min(1) }),
  reschedule_appointment: z.object({ appointment_id: z.string().min(1), date, time }),
};

export class DemoBackend implements BookingBackend {
  readonly kind = "demo" as const;
  private state: State;

  constructor(
    private readonly opts: { statePath?: string; publicUrl: string; now?: () => Date; sms?: boolean } = { publicUrl: "http://localhost:8080" },
  ) {
    this.state = this.load();
  }

  private now() {
    return this.opts.now?.() ?? new Date();
  }

  // ─── State ──────────────────────────────────────────────────────────────

  private load(): State {
    const fresh: State = { clients: [{ id: "cl_jane", firstName: "Jane", lastName: "Cooper", phone: "+15125550100" }], appointments: [], calls: [] };
    if (this.opts.statePath && existsSync(this.opts.statePath)) {
      try {
        return { ...fresh, ...(JSON.parse(readFileSync(this.opts.statePath, "utf8")) as Partial<State>) };
      } catch {
        return fresh;
      }
    }
    return fresh;
  }

  private save() {
    if (!this.opts.statePath) return;
    mkdirSync(dirname(this.opts.statePath), { recursive: true });
    // Keep the file small: only what callers created, and the last 50 call logs.
    writeFileSync(this.opts.statePath, JSON.stringify({ ...this.state, calls: this.state.calls.slice(-50) }, null, 2));
  }

  /** Recent calls, newest first (for the live dashboard). */
  recentCalls() {
    return [...this.state.calls].reverse();
  }

  /** Confirms a deposit from the demo checkout page (no card is charged in the demo). */
  confirmDeposit(appointmentId: string) {
    const a = this.state.appointments.find((x) => x.id === appointmentId);
    if (!a || a.status !== "PENDING_DEPOSIT") return null;
    a.status = "CONFIRMED";
    this.save();
    return this.describe(a);
  }

  appointment(appointmentId: string) {
    const a = this.state.appointments.find((x) => x.id === appointmentId);
    return a ? { ...a, description: this.describe(a), depositCents: this.depositFor(a.serviceIds) } : null;
  }

  // ─── Calendar ───────────────────────────────────────────────────────────

  /** The salon's existing bookings for a day: a few fixed blocks per person, then real bookings. */
  private busy(staffId: string, date: string, excludeId?: string): { start: number; end: number }[] {
    const blocks: { start: number; end: number }[] = [];
    const hours = HOURS[dayOfWeek(date)];
    if (hours) {
      for (let t = hours[0]; t < hours[1]; t += 60) {
        if (hash01(`${staffId}|${date}|${t}`) < 0.42) blocks.push({ start: t, end: t + (hash01(`${date}|${t}|${staffId}`) < 0.5 ? 60 : 90) });
      }
    }
    for (const a of this.state.appointments) {
      if (a.staffId !== staffId || a.status === "CANCELLED" || a.id === excludeId) continue;
      const s = new Date(a.startsAt);
      if (localDate(s, TZ) !== date) continue;
      const start = timeToMinutes(localTime(s, TZ));
      blocks.push({ start, end: start + (new Date(a.endsAt).getTime() - s.getTime()) / 60_000 });
    }
    return blocks;
  }

  private services(serviceIds: string[]) {
    const found = serviceIds.map((id) => SERVICES.find((s) => s.id === id));
    if (found.some((s) => !s)) throw new ToolError("unknown_service", "Use service ids from the business information.");
    return found as Service[];
  }

  private freeStarts(serviceIds: string[], staffId: string | null, date: string, excludeId?: string) {
    const services = this.services(serviceIds);
    const duration = services.reduce((n, s) => n + s.durationMin, 0);
    const hours = HOURS[dayOfWeek(date)];
    const staff = STAFF.filter((st) => services.every((s) => s.staffIds.includes(st.id)) && (!staffId || st.id === staffId));
    if (staffId && !staff.length) throw new ToolError("staff_cannot_do_service", "That person doesn't offer this service.");
    const today = localDate(this.now(), TZ);
    if (!hours || date < today || date > addDays(today, MAX_ADVANCE_DAYS)) return { duration, slots: [] as { time: string; staffIds: string[] }[] };
    const earliest = this.now().getTime() + MIN_LEAD_MIN * 60_000;
    const slots: { time: string; staffIds: string[] }[] = [];
    for (let t = hours[0]; t + duration <= hours[1]; t += SLOT_STEP_MIN) {
      if (atLocal(date, minutesToTime(t), TZ).getTime() < earliest) continue;
      const free = staff.filter((st) => this.busy(st.id, date, excludeId).every((b) => t + duration <= b.start || t >= b.end)).map((st) => st.id);
      if (free.length) slots.push({ time: minutesToTime(t), staffIds: free });
    }
    return { duration, slots };
  }

  private depositFor(serviceIds: string[]) {
    if (this.opts.sms === false) return 0; // the deposit link goes out by text
    const total = this.services(serviceIds).reduce((n, s) => n + s.priceCents, 0);
    return total >= DEPOSIT_FROM_CENTS ? Math.round((total * DEPOSIT_PCT) / 100) : 0;
  }

  private describe(a: Appointment) {
    const s = new Date(a.startsAt);
    const names = this.services(a.serviceIds).map((x) => x.name).join(" and ");
    const who = STAFF.find((x) => x.id === a.staffId)?.name ?? "";
    return `${names} with ${who} on ${spokenDate(localDate(s, TZ))} at ${spokenTime(localTime(s, TZ))}`;
  }

  // ─── Session ────────────────────────────────────────────────────────────

  private clientByPhone(phone: string) {
    return this.state.clients.find((c) => c.phone === phone) ?? null;
  }

  private callerContext(client: Client | null): CallerInfo {
    if (!client) return { clientId: null, firstName: null, context: "New caller: no client record for this number yet." };
    const now = this.now();
    const mine = this.state.appointments.filter((a) => a.clientId === client.id && a.status !== "CANCELLED");
    const upcoming = mine.filter((a) => new Date(a.startsAt) > now);
    const past = mine.filter((a) => new Date(a.startsAt) <= now).slice(-3);
    const line = (a: Appointment) => {
      const s = new Date(a.startsAt);
      return `  ${a.id}: ${localDate(s, TZ)} ${localTime(s, TZ)}, ${this.services(a.serviceIds).map((x) => x.name).join(" + ")} with ${STAFF.find((x) => x.id === a.staffId)?.name}${a.status === "PENDING_DEPOSIT" ? " (waiting for deposit)" : ""}`;
    };
    const lines = [`Known client: ${client.firstName}${client.lastName ? ` ${client.lastName}` : ""} (calling from their number on file).`];
    lines.push(upcoming.length ? `Upcoming appointments (id: when, what):\n${upcoming.map(line).join("\n")}` : "No upcoming appointments.");
    if (client.id === "cl_jane") lines.push("Past visits: Balayage with Sofia about 10 weeks ago; she usually rebooks every 10–12 weeks.");
    else if (past.length) lines.push(`Past visits:\n${past.map(line).join("\n")}`);
    return { clientId: client.id, firstName: client.firstName, context: lines.join("\n") };
  }

  async startSession(input: { callSid: string; callerPhone: string }): Promise<SessionInfo> {
    return { business: this.business(), caller: this.callerContext(this.clientByPhone(input.callerPhone)) };
  }

  business() {
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const lines = [
      "Business: Luna Hair Studio",
      "About: A friendly hair, color and nail studio in East Austin. Free parking behind the building.",
      "Address: 1801 E 6th St, Austin, TX 78702",
      `Currency: USD. Time zone: ${TZ}.`,
      "",
      "Opening hours:",
      ...days.map((d, i) => `  ${d}: ${HOURS[i] ? `${minutesToTime(HOURS[i]![0])}–${minutesToTime(HOURS[i]![1])}` : "closed"}`),
      "",
      "Team (id: name, title):",
      ...STAFF.map((s) => `  ${s.id}: ${s.name}, ${s.title}`),
      "",
      "Services (id: name, category, duration, price, who does it):",
      ...SERVICES.flatMap((s) => [`  ${s.id}: ${s.name} (${s.category}), ${s.durationMin} min, ${money(s.priceCents)}, staff ${s.staffIds.join(" ")}`, ...(s.description ? [`    ${s.description}`] : [])]),
      "",
      "Booking rules:",
      `  Clients can book from ${MIN_LEAD_MIN} minutes ahead up to ${MAX_ADVANCE_DAYS} days ahead.`,
      `  Free cancellation up to ${CANCEL_WINDOW_H} hours before the visit; later cancellations go to a team member.`,
      this.opts.sms === false
        ? "  Payment is at the visit. Text messages aren't available on this line: never offer to text anything, and set text_confirmation to false."
        : `  Bookings of ${money(DEPOSIT_FROM_CENTS)} or more need a ${DEPOSIT_PCT}% deposit by card through a secure link we text; the rest is paid at the visit. Otherwise payment is at the visit.`,
    ];
    return { slug: "luna-hair-studio", name: "Luna Hair Studio", timezone: TZ, knowledge: lines.join("\n"), instructions: "When someone books a haircut, you may mention once that a blowout can be added. Never pressure." };
  }

  // ─── Tools ──────────────────────────────────────────────────────────────

  async runTool(call: ToolCall): Promise<ToolOutcome> {
    const schema = toolSchemas[call.name as keyof typeof toolSchemas];
    if (!schema) return { result: { error: `unknown tool ${call.name}` }, isError: true };
    const parsed = schema.safeParse(call.input);
    if (!parsed.success) return { result: { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, isError: true };
    try {
      switch (call.name) {
        case "find_available_times":
          return { result: this.findTimes(parsed.data as z.infer<typeof toolSchemas.find_available_times>) };
        case "book_appointment":
          return this.book(call, parsed.data as z.infer<typeof toolSchemas.book_appointment>);
        case "cancel_appointment":
          return this.cancel(call, (parsed.data as z.infer<typeof toolSchemas.cancel_appointment>).appointment_id);
        case "reschedule_appointment":
          return this.reschedule(call, parsed.data as z.infer<typeof toolSchemas.reschedule_appointment>);
      }
    } catch (error) {
      if (error instanceof ToolError) return { result: { error: error.code, note: error.note }, isError: true };
      throw error;
    }
    return { result: { error: "unreachable" }, isError: true };
  }

  private findTimes(input: z.infer<typeof toolSchemas.find_available_times>) {
    const { slots } = this.freeStarts(input.service_ids, input.staff_id, input.date);
    const name = (id: string) => STAFF.find((s) => s.id === id)?.name ?? id;
    const step = Math.max(1, Math.ceil(slots.length / 12));
    const times = slots.filter((_, i) => i % step === 0).map((s) => ({ time: s.time, spoken: spokenTime(s.time), staff: s.staffIds.map(name) }));
    if (times.length) return { date: input.date, spoken_date: spokenDate(input.date), times, total: slots.length };
    // Nothing that day: point at the next day that has room, so the caller hears an alternative.
    for (let d = 1; d <= 14; d++) {
      const next = addDays(input.date, d);
      const more = this.freeStarts(input.service_ids, input.staff_id, next).slots;
      if (more.length) {
        return { date: input.date, times: [], closed: !HOURS[dayOfWeek(input.date)], next_available: { date: next, spoken_date: spokenDate(next), first_times: more.slice(0, 4).map((s) => spokenTime(s.time)) } };
      }
    }
    return { date: input.date, times: [], note: "Nothing in the next two weeks; offer to pass a message to the team." };
  }

  private book(call: ToolCall, input: z.infer<typeof toolSchemas.book_appointment>): ToolOutcome {
    const { duration, slots } = this.freeStarts(input.service_ids, input.staff_id, input.date);
    const slot = slots.find((s) => s.time === input.time);
    if (!slot) return { result: { error: "time_not_available", note: "That time was just taken or isn't offered. Check find_available_times again." }, isError: true };
    let client = this.clientByPhone(call.callerPhone);
    if (!client) {
      client = { id: `cl_${randomUUID().slice(0, 8)}`, firstName: input.first_name, lastName: input.last_name, phone: call.callerPhone };
      this.state.clients.push(client);
    }
    const startsAt = atLocal(input.date, input.time, TZ);
    const deposit = this.depositFor(input.service_ids);
    const a: Appointment = {
      id: `ap_${randomUUID().slice(0, 8)}`,
      clientId: client.id,
      serviceIds: input.service_ids,
      staffId: input.staff_id ?? slot.staffIds[0]!,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + duration * 60_000).toISOString(),
      status: deposit ? "PENDING_DEPOSIT" : "CONFIRMED",
      bookedByAi: true,
    };
    this.state.appointments.push(a);
    this.save();
    const summary = this.describe(a);
    const price = this.services(a.serviceIds).reduce((n, s) => n + s.priceCents, 0);
    if (deposit) {
      return {
        result: { status: "held_pending_deposit", appointment_id: a.id, summary, deposit: money(deposit), note: "The spot is held. A secure deposit link is being texted to the caller now; the booking confirms when it's paid." },
        booked: { appointmentId: a.id, summary, priceCents: price },
        clientId: client.id,
        textLink: { url: `${this.opts.publicUrl}/demo/deposit/${a.id}`, reason: "payment" },
      };
    }
    return {
      result: { status: "confirmed", appointment_id: a.id, summary, price: money(price), texted_confirmation: input.text_confirmation && this.opts.sms !== false },
      booked: { appointmentId: a.id, summary, priceCents: price },
      clientId: client.id,
      ...(input.text_confirmation && this.opts.sms !== false ? { textLink: { url: `${this.opts.publicUrl}/demo/booking/${a.id}`, reason: "manage" as const } } : {}),
    };
  }

  private mine(call: ToolCall, appointmentId: string) {
    const client = this.clientByPhone(call.callerPhone);
    const a = this.state.appointments.find((x) => x.id === appointmentId && x.clientId === client?.id && x.status !== "CANCELLED");
    if (!a || new Date(a.startsAt) < this.now()) throw new ToolError("not_found", "Only the caller's own upcoming appointments (ids in the client info).");
    return a;
  }

  private cancel(call: ToolCall, appointmentId: string): ToolOutcome {
    const a = this.mine(call, appointmentId);
    if (new Date(a.startsAt).getTime() - this.now().getTime() < CANCEL_WINDOW_H * 3_600_000) {
      return { result: { error: "late_cancellation", note: `Within ${CANCEL_WINDOW_H} hours of the visit: offer to transfer to the team or take a message.` }, isError: true };
    }
    a.status = "CANCELLED";
    this.save();
    return { result: { status: "cancelled", summary: this.describe(a) } };
  }

  private reschedule(call: ToolCall, input: z.infer<typeof toolSchemas.reschedule_appointment>): ToolOutcome {
    const a = this.mine(call, input.appointment_id);
    const { duration, slots } = this.freeStarts(a.serviceIds, a.staffId, input.date, a.id);
    if (!slots.some((s) => s.time === input.time)) return { result: { error: "time_not_available" }, isError: true };
    const startsAt = atLocal(input.date, input.time, TZ);
    a.startsAt = startsAt.toISOString();
    a.endsAt = new Date(startsAt.getTime() + duration * 60_000).toISOString();
    this.save();
    return { result: { status: "rescheduled", summary: this.describe(a) } };
  }

  async logCall(log: CallLog) {
    this.state.calls.push(log);
    this.save();
  }
}

export class ToolError extends Error {
  constructor(
    readonly code: string,
    readonly note?: string,
  ) {
    super(code);
  }
}

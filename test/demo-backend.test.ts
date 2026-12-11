import { describe, expect, it } from "vitest";
import { DemoBackend } from "../src/backend/demo.js";

// Tuesday 2026-12-08, 9:00 in Austin.
const NOW = new Date("2026-12-08T15:00:00Z");
const make = () => new DemoBackend({ publicUrl: "https://demo.test", now: () => NOW });
const call = (b: DemoBackend, name: string, input: unknown, callerPhone = "+15125550111") => b.runTool({ callSid: "CA1", callerPhone, clientId: null, name, input });

describe("DemoBackend", () => {
  it("recognizes a known caller and knows their history", async () => {
    const s = await make().startSession({ callSid: "CA1", callerPhone: "+15125550100" });
    expect(s.caller.firstName).toBe("Jane");
    expect(s.caller.context).toMatch(/Balayage with Sofia/);
    expect(s.business.knowledge).toMatch(/sv_balayage: Balayage/);
  });

  it("treats an unknown number as a new caller", async () => {
    const s = await make().startSession({ callSid: "CA1", callerPhone: "+15125550111" });
    expect(s.caller.clientId).toBeNull();
  });

  it("offers times with a spoken form, and the next open day when closed", async () => {
    const b = make();
    const open = (await call(b, "find_available_times", { service_ids: ["sv_cut_w"], date: "2026-12-10", staff_id: null })).result as { times: { time: string; spoken: string }[] };
    expect(open.times.length).toBeGreaterThan(0);
    expect(open.times[0]!.spoken).toMatch(/AM|PM/);
    const monday = (await call(b, "find_available_times", { service_ids: ["sv_cut_w"], date: "2026-12-14", staff_id: null })).result as { closed: boolean; next_available: { date: string } };
    expect(monday.closed).toBe(true);
    expect(monday.next_available.date).toBe("2026-12-15");
  });

  it("books a new caller, holds deposits for big services, and remembers them", async () => {
    const b = make();
    const r = (await call(b, "find_available_times", { service_ids: ["sv_balayage"], date: "2026-12-11", staff_id: null })).result as { times: { time: string }[] };
    const booked = await call(b, "book_appointment", { service_ids: ["sv_balayage"], staff_id: null, date: "2026-12-11", time: r.times[0]!.time, first_name: "Nora", last_name: null, text_confirmation: true });
    expect(booked.isError).toBeFalsy();
    expect(booked.result).toMatchObject({ status: "held_pending_deposit", deposit: "$44" });
    expect(booked.textLink?.reason).toBe("payment");
    const again = await b.startSession({ callSid: "CA2", callerPhone: "+15125550111" });
    expect(again.caller.firstName).toBe("Nora");
    expect(again.caller.context).toMatch(/waiting for deposit/);
    // The slot is gone now.
    const second = await call(b, "book_appointment", { service_ids: ["sv_balayage"], staff_id: null, date: "2026-12-11", time: r.times[0]!.time, first_name: "Other", last_name: null, text_confirmation: false }, "+15125550112");
    expect(second.result).toMatchObject({ error: "time_not_available" });
  });

  it("with texting off, asks for no deposit, sends no link and says so in the rules", async () => {
    const b = new DemoBackend({ publicUrl: "https://demo.test", now: () => NOW, sms: false });
    const s = await b.startSession({ callSid: "CA1", callerPhone: "+15125550111" });
    expect(s.business.knowledge).toMatch(/never offer to text/);
    const r = (await call(b, "find_available_times", { service_ids: ["sv_balayage"], date: "2026-12-11", staff_id: null })).result as { times: { time: string }[] };
    const booked = await call(b, "book_appointment", { service_ids: ["sv_balayage"], staff_id: null, date: "2026-12-11", time: r.times[0]!.time, first_name: "Nora", last_name: null, text_confirmation: true });
    expect(booked.result).toMatchObject({ status: "confirmed", texted_confirmation: false });
    expect(booked.textLink).toBeUndefined();
  });

  it("confirms small bookings without a deposit", async () => {
    const b = make();
    const r = (await call(b, "find_available_times", { service_ids: ["sv_cut_m"], date: "2026-12-10", staff_id: "st_diego" })).result as { times: { time: string }[] };
    const booked = await call(b, "book_appointment", { service_ids: ["sv_cut_m"], staff_id: "st_diego", date: "2026-12-10", time: r.times[0]!.time, first_name: "Sam", last_name: null, text_confirmation: false });
    expect(booked.result).toMatchObject({ status: "confirmed" });
    expect(booked.textLink).toBeUndefined();
  });

  it("reschedules and cancels only the caller's own appointments, outside the window", async () => {
    const b = make();
    const day = "2026-12-12";
    const t = ((await call(b, "find_available_times", { service_ids: ["sv_gel"], date: day, staff_id: null })).result as { times: { time: string }[] }).times;
    const booked = await call(b, "book_appointment", { service_ids: ["sv_gel"], staff_id: null, date: day, time: t[0]!.time, first_name: "Lia", last_name: null, text_confirmation: false });
    const id = booked.booked!.appointmentId;
    expect((await call(b, "cancel_appointment", { appointment_id: id }, "+15125550999")).result).toMatchObject({ error: "not_found" });
    const moved = await call(b, "reschedule_appointment", { appointment_id: id, date: day, time: t[1]!.time });
    expect(moved.result).toMatchObject({ status: "rescheduled" });
    expect((await call(b, "cancel_appointment", { appointment_id: id })).result).toMatchObject({ status: "cancelled" });
  });

  it("refuses cancellations inside 24 hours", async () => {
    const b = make();
    const t = ((await call(b, "find_available_times", { service_ids: ["sv_cut_m"], date: "2026-12-08", staff_id: null })).result as { times: { time: string }[] }).times;
    const booked = await call(b, "book_appointment", { service_ids: ["sv_cut_m"], staff_id: null, date: "2026-12-08", time: t[0]!.time, first_name: "Ray", last_name: null, text_confirmation: false });
    expect((await call(b, "cancel_appointment", { appointment_id: booked.booked!.appointmentId })).result).toMatchObject({ error: "late_cancellation" });
  });

  it("rejects bad input and unknown services", async () => {
    const b = make();
    expect((await call(b, "find_available_times", { service_ids: ["nope"], date: "2026-12-10", staff_id: null })).isError).toBe(true);
    expect((await call(b, "find_available_times", { service_ids: ["sv_gel"], date: "tomorrow", staff_id: null })).isError).toBe(true);
    expect((await call(b, "drop_tables", {})).isError).toBe(true);
  });
});

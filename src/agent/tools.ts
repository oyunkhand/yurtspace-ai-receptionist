import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

/*
 * Tools the receptionist can call. The first four run in the booking backend (the demo salon or
 * YurtSpace); the last three control the call itself and run in the call session.
 * All are strict, so inputs always match the schema; the backend validates them again anyway.
 */

const str = { type: "string" } as const;
const nullableStr = { type: ["string", "null"] } as const;
const date = { type: "string", description: "YYYY-MM-DD, in the business time zone" } as const;
const time = { type: "string", description: "HH:mm, 24-hour, in the business time zone" } as const;

export const TOOLS: Anthropic.Tool[] = [
  {
    name: "find_available_times",
    description:
      "Find start times the caller can book on one date, for one or more services done back to back. Use service and staff ids from the business information; staff_id null means anyone. Returns times with a spoken form and who is free; when the day is full or closed it suggests the next day with room.",
    input_schema: {
      type: "object",
      properties: { service_ids: { type: "array", items: str }, date, staff_id: nullableStr },
      required: ["service_ids", "date", "staff_id"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "book_appointment",
    description:
      "Book the caller in, using their phone number on this call. Only after the caller clearly said yes to these exact services, day and time (and person, if they chose one), and only for a time find_available_times offered. first_name is required for new callers (use the known name otherwise). Returns the booking; a deposit link is texted automatically when one is needed.",
    input_schema: {
      type: "object",
      properties: {
        service_ids: { type: "array", items: str },
        staff_id: nullableStr,
        date,
        time,
        first_name: str,
        last_name: nullableStr,
        text_confirmation: { type: "boolean", description: "The caller wants a text message confirmation." },
      },
      required: ["service_ids", "staff_id", "date", "time", "first_name", "last_name", "text_confirmation"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "cancel_appointment",
    description: "Cancel one of the caller's upcoming appointments (ids are in the caller info). Only after they confirmed which one. Late cancellations are refused: offer the team instead.",
    input_schema: { type: "object", properties: { appointment_id: str }, required: ["appointment_id"], additionalProperties: false },
    strict: true,
  },
  {
    name: "reschedule_appointment",
    description: "Move one of the caller's upcoming appointments to another time with the same person and services. Check the time with find_available_times first and get a clear yes.",
    input_schema: { type: "object", properties: { appointment_id: str, date, time }, required: ["appointment_id", "date", "time"], additionalProperties: false },
    strict: true,
  },
  {
    name: "switch_language",
    description: "Switch the call's speech recognition and voice to another language. Call it as soon as the caller speaks or asks for that language, then answer in it.",
    input_schema: { type: "object", properties: { language: { type: "string", enum: ["en", "es"] } }, required: ["language"], additionalProperties: false },
    strict: true,
  },
  {
    name: "transfer_to_staff",
    description:
      "Connect the caller to a person at the business. Use when they ask for a person, or for complaints, refunds, fee waivers, medical or allergy questions, late cancellations, or anything not covered. Say you're connecting them before calling this. The summary is shown to the staff member.",
    input_schema: { type: "object", properties: { summary: { type: "string", description: "One or two sentences: who is calling and what they need." } }, required: ["summary"], additionalProperties: false },
    strict: true,
  },
  {
    name: "end_call",
    description: "Hang up after you said goodbye, when the caller has nothing else.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
];

export const CALL_TOOLS = {
  switch_language: z.object({ language: z.enum(["en", "es"]) }),
  transfer_to_staff: z.object({ summary: z.string().min(1).max(1000) }),
  end_call: z.object({}),
};

export type CallToolName = keyof typeof CALL_TOOLS;
export const isCallTool = (name: string): name is CallToolName => name in CALL_TOOLS;

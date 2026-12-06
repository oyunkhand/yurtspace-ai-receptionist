import { EventEmitter } from "node:events";

/*
 * What happens on calls, for the live dashboard on the demo page (Server-Sent Events). Phone
 * numbers are masked before anything leaves the server.
 */

export type CallEvent =
  | { type: "call_started"; callSid: string; caller: string; known: boolean; direction: "inbound" | "outbound"; at: string }
  | { type: "caller"; callSid: string; text: string; at: string }
  | { type: "agent"; callSid: string; text: string; interrupted: boolean; at: string }
  | { type: "tool"; callSid: string; name: string; input: unknown; result: unknown; isError: boolean; ms: number; at: string }
  | { type: "language"; callSid: string; language: string; at: string }
  | { type: "sms"; callSid: string; reason: string; at: string }
  | { type: "call_ended"; callSid: string; outcome: string; summary: string; seconds: number; at: string };

export const maskPhone = (p: string) => (p.length > 4 ? `•••${p.slice(-4)}` : p);

type Without<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export class CallEvents {
  private readonly emitter = new EventEmitter();
  private readonly recent: CallEvent[] = [];

  constructor(private readonly keep = 300) {
    this.emitter.setMaxListeners(200);
  }

  emit(e: Without<CallEvent, "at">) {
    const event = { ...e, at: new Date().toISOString() } as CallEvent;
    this.recent.push(event);
    if (this.recent.length > this.keep) this.recent.splice(0, this.recent.length - this.keep);
    this.emitter.emit("event", event);
  }

  history() {
    return [...this.recent];
  }

  subscribe(fn: (e: CallEvent) => void) {
    this.emitter.on("event", fn);
    return () => this.emitter.off("event", fn);
  }
}

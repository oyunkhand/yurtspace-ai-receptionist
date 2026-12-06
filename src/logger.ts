import { pino } from "pino";

export type Logger = pino.Logger;

export function createLogger(level = "info"): Logger {
  return pino({
    level,
    redact: ["*.TWILIO_AUTH_TOKEN", "*.authorization", "*.YURTSPACE_VOICE_SECRET"],
    ...(process.env.NODE_ENV === "production" ? {} : { transport: { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } } }),
  });
}

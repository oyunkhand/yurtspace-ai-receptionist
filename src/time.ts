import { formatInTimeZone, fromZonedTime } from "date-fns-tz";

/*
 * Times are stored as UTC instants; the business has a time zone. Dates the model sees are local
 * "YYYY-MM-DD" and times "HH:mm" (24h). Times it says out loud are "2:30 PM".
 */

export const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
export const isTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

export const atLocal = (date: string, time: string, tz: string) => fromZonedTime(`${date}T${time}:00`, tz);
export const localDate = (d: Date, tz: string) => formatInTimeZone(d, tz, "yyyy-MM-dd");
export const localTime = (d: Date, tz: string) => formatInTimeZone(d, tz, "HH:mm");

export function addDays(date: string, n: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday. */
export const dayOfWeek = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

export function spokenTime(hhmm: string, lang: "en" | "es" = "en") {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  if (lang === "es") return m ? `${h}:${String(m).padStart(2, "0")}` : `${h}:00`;
  const suffix = h < 12 ? "AM" : "PM";
  const h12 = h % 12 || 12;
  return m ? `${h12}:${String(m).padStart(2, "0")} ${suffix}` : `${h12} ${suffix}`;
}

export function spokenDate(date: string, lang: "en" | "es" = "en") {
  return new Intl.DateTimeFormat(lang === "es" ? "es-US" : "en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
}

export const minutesToTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
export const timeToMinutes = (t: string) => {
  const [h, m] = t.split(":").map(Number) as [number, number];
  return h * 60 + m;
};

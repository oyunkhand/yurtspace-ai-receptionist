import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

/*
 * "Call me" on the demo page dials a visitor so judges can try the receptionist without
 * dialing in. Public phone triggers attract toll fraud, so: allowed countries only, mobile or
 * fixed-line numbers (no premium/shared-cost), a daily cap per number, per IP and in total.
 * See https://www.twilio.com/docs/usage/anti-fraud-developer-guide
 */

export type CallMeLimits = { countries: string[]; perNumber: number; total: number };

export class CallMeGuard {
  private day = "";
  private perNumber = new Map<string, number>();
  private perIp = new Map<string, number>();
  private total = 0;

  constructor(
    private readonly limits: CallMeLimits,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private roll() {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.perNumber.clear();
      this.perIp.clear();
      this.total = 0;
    }
  }

  /** The E.164 number to call, or why not. Counts the attempt when allowed. */
  check(raw: string, ip: string): { ok: true; e164: string } | { ok: false; error: string } {
    this.roll();
    const phone = parsePhoneNumberFromString(raw, (this.limits.countries[0] ?? "US") as CountryCode);
    if (!phone?.isValid()) return { ok: false, error: "invalid_phone" };
    if (!phone.country || !this.limits.countries.includes(phone.country)) return { ok: false, error: "country_not_supported" };
    const type = phone.getType();
    if (type && !["MOBILE", "FIXED_LINE", "FIXED_LINE_OR_MOBILE"].includes(type)) return { ok: false, error: "number_type_not_supported" };
    const e164 = phone.number;
    if (this.total >= this.limits.total) return { ok: false, error: "daily_limit" };
    if ((this.perNumber.get(e164) ?? 0) >= this.limits.perNumber) return { ok: false, error: "number_limit" };
    if ((this.perIp.get(ip) ?? 0) >= this.limits.perNumber * 2) return { ok: false, error: "ip_limit" };
    this.total++;
    this.perNumber.set(e164, (this.perNumber.get(e164) ?? 0) + 1);
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    return { ok: true, e164 };
  }
}

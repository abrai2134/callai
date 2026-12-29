import { config } from "./config.ts";

export type Repeat = "none" | "daily" | "weekdays" | "weekly";
export const REPEATS = ["none", "daily", "weekdays", "weekly"] as const;

function parts(ms: number) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: config.timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(ms).map((x) => [x.type, x.value]),
  );
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-01-31T18:30" in the owner's timezone. */
export function toLocal(ms: number): string {
  const p = parts(ms);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

export function fromLocal(text: string): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(text);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  if (new Date(wall).toISOString().slice(0, 16) !== text) return null; // e.g. 31 February
  const offset = (ms: number) => {
    const p = parts(ms);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
  };
  const guess = wall - offset(wall);
  return wall - offset(guess);
}

export function human(ms: number): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone: config.timezone, dateStyle: "full", timeStyle: "short" }).format(ms);
}

const dayShift = (local: string, days: number) => {
  const d = new Date(local.slice(0, 10) + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10) + local.slice(10);
};
const weekday = (local: string) => new Date(local.slice(0, 10) + "T00:00:00Z").getUTCDay();

/** Next run strictly after `after`, keeping the wall-clock time of the first run. */
export function nextOccurrence(anchor: number, repeat: Repeat, after: number): number | null {
  if (repeat === "none") return null;
  let local = toLocal(anchor);
  // Jump close to `after` so an old anchor does not loop through years.
  const step = repeat === "weekly" ? 7 : 1;
  const skip = Math.floor((after - anchor) / (step * 86_400_000)) - 1;
  if (skip > 0) local = dayShift(local, skip * step);
  for (;;) {
    const ms = fromLocal(local)!;
    const dow = weekday(local);
    if (ms > after && !(repeat === "weekdays" && (dow === 0 || dow === 6))) return ms;
    local = dayShift(local, step);
  }
}

export function withinHours(ms: number): boolean {
  const { h } = parts(ms);
  return h >= config.callFrom && h < config.callUntil;
}

/** `ms` itself when calling is allowed then, otherwise the next opening time. */
export function nextAllowed(ms: number): number {
  if (withinHours(ms)) return ms;
  const local = toLocal(ms);
  const day = parts(ms).h < config.callFrom ? local : dayShift(local, 1);
  return fromLocal(`${day.slice(0, 10)}T${pad(config.callFrom)}:00`)!;
}

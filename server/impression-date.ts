// Timezone-locked (Asia/Shanghai) date helpers for impression profile active-day tracking.
// Host OS may run in GMT/UTC; active-day keys use Beijing time consistently.

const IMPRESSION_TIMEZONE = "Asia/Shanghai" as const;

export interface BeijingDateParts {
  year: number;
  month: number;
  day: number;
  dateKey: string;
  hour: number;
  minute: number;
  second: number;
  minutesOfDay: number;
}

const partsFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: IMPRESSION_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function beijingParts(nowMs: number = Date.now()): BeijingDateParts {
  const parts = partsFormatter.formatToParts(new Date(nowMs));
  const pick = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((part) => part.type === type)?.value ?? "0";
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = pick("hour") % 24;
  const minute = pick("minute");
  const second = pick("second");
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return {
    year,
    month,
    day,
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
  };
}

export function beijingDateKey(nowMs: number = Date.now()): string {
  return beijingParts(nowMs).dateKey;
}

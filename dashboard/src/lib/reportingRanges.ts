/**
 * CAHY CyberWatch reporting cycle helpers (Vietnam local wall-clock dates).
 * - Reporting week: Wednesday (Thứ 4) 00:00 -> Tuesday (Thứ 3) 23:59
 * - Reporting month: Day 14 00:00 -> Day 13 next month 23:59
 */

export interface ReportingWindow {
  start: Date;
  end: Date;
  cycleEnd: Date;
  startDate: string;
  endDate: string;
  cycleEndDate: string;
}

export interface DateRangeStrings {
  start: Date;
  end: Date;
  startDate: string;
  endDate: string;
}

export function toInputDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function formatViShort(dateStr: string): string {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function formatViCompact(dateStr: string): string {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}`;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

export function getCurrentReportingWeek(now: Date = new Date()): ReportingWindow {
  const todayStart = startOfDay(now);
  const daysSinceWed = (todayStart.getDay() - 3 + 7) % 7;
  const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - daysSinceWed, 0, 0, 0, 0);
  const cycleEnd = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
  const end = endOfDay(now);

  return {
    start,
    end,
    cycleEnd,
    startDate: toInputDate(start),
    endDate: toInputDate(end),
    cycleEndDate: toInputDate(cycleEnd),
  };
}

export function getPreviousReportingWeek(now: Date = new Date()): DateRangeStrings {
  const current = getCurrentReportingWeek(now);
  const start = new Date(
    current.start.getFullYear(),
    current.start.getMonth(),
    current.start.getDate() - 7,
    0,
    0,
    0,
    0
  );
  const end = new Date(
    current.start.getFullYear(),
    current.start.getMonth(),
    current.start.getDate() - 1,
    23,
    59,
    59,
    999
  );
  return {
    start,
    end,
    startDate: toInputDate(start),
    endDate: toInputDate(end),
  };
}

export function getCurrentReportingMonth(now: Date = new Date()): ReportingWindow {
  const y = now.getFullYear();
  const m = now.getMonth();
  const start = now.getDate() >= 14 ? new Date(y, m, 14, 0, 0, 0, 0) : new Date(y, m - 1, 14, 0, 0, 0, 0);
  const cycleEnd =
    now.getDate() >= 14
      ? new Date(y, m + 1, 13, 23, 59, 59, 999)
      : new Date(y, m, 13, 23, 59, 59, 999);
  const end = endOfDay(now);

  return {
    start,
    end,
    cycleEnd,
    startDate: toInputDate(start),
    endDate: toInputDate(end),
    cycleEndDate: toInputDate(cycleEnd),
  };
}

export function getPreviousReportingMonth(now: Date = new Date()): DateRangeStrings {
  const cur = getCurrentReportingMonth(now);
  const start = new Date(cur.start.getFullYear(), cur.start.getMonth() - 1, 14, 0, 0, 0, 0);
  const end = new Date(cur.start.getFullYear(), cur.start.getMonth(), 13, 23, 59, 59, 999);
  return {
    start,
    end,
    startDate: toInputDate(start),
    endDate: toInputDate(end),
  };
}

export function getRollingRange(days: number, now: Date = new Date()): { startDate: string; endDate: string } {
  const todayStart = startOfDay(now);
  const span = Math.max(1, days) - 1;
  const start = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate() - span, 0, 0, 0, 0);
  return {
    startDate: toInputDate(start),
    endDate: toInputDate(todayStart),
  };
}

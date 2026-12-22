import { setImmediate } from "node:timers/promises";
import { CronExpressionParser } from "cron-parser";

const LOOP_LIMIT_ERROR = "Invalid expression, loop limit exceeded";
const TIME_SPAN_ERROR = "Out of the time span range";

// The library resolves a DST fold or gap from where a sequence starts: one started inside the
// repeated hour yields its second copy, one started after a skipped time never yields the
// shifted run. Starting a little earlier and dropping what falls before the window makes a
// scan of any width agree with one long scan, so minute polling neither runs twice nor skips.
// Must remain >= the largest IANA fall-back shift (currently 2h in Antarctica/Troll).
const DST_LEAD_MS = 3 * 3600000;
const BRIDGE_LEAD_MS = 2 * 3600000;
const DAY_MS = 86400000;
const SUB_HOUR_SCAN_HORIZON_MS = 9 * 366 * DAY_MS;

// cron-parser only deduplicates standard 60-minute fall-back transitions: sub-hour drops
// (<60m, e.g. Australia/Lord_Howe) hit its addHour() loop limit, while >60m drops (e.g.
// Antarctica/Troll 120m) skip dstEnd tracking and emit repeated local times twice.
const needsBridge = (dropMinutes: number) => dropMinutes > 0 && dropMinutes !== 60;
const causesLoopLimit = (dropMinutes: number) => dropMinutes > 0 && dropMinutes < 60;

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function getOffsetFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = offsetFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    });
    offsetFormatters.set(timezone, formatter);
  }
  return formatter;
}

function offsetMinutes(formatter: Intl.DateTimeFormat, at: number): number {
  const raw = formatter.formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? "";
  if (raw === "GMT" || raw === "UTC") return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]) + Number(match[4] ?? 0) / 60);
}

function findNextFallBack(
  timezone: string,
  from: number,
  maxEnd: number,
  accept: (dropMinutes: number) => boolean,
): { at: number; shiftMs: number } | null {
  const formatter = getOffsetFormatter(timezone);
  let prevTime = from;
  let prevOffset = offsetMinutes(formatter, prevTime);
  for (let day = from + DAY_MS; prevTime < maxEnd; day += DAY_MS) {
    const probe = Math.min(day, maxEnd);
    const curOffset = offsetMinutes(formatter, probe);
    if (prevOffset - curOffset > 0) {
      let lo = prevTime;
      let hi = probe;
      while (hi - lo > 60000) {
        const mid = lo + Math.floor((hi - lo) / 120000) * 60000;
        if (mid <= lo) break;
        if (offsetMinutes(formatter, mid) < prevOffset) {
          hi = mid;
        } else {
          lo = mid;
        }
      }
      const at = Math.floor(hi / 60000) * 60000;
      const before = offsetMinutes(formatter, at - 60000);
      const after = offsetMinutes(formatter, at);
      const drop = before - after;
      if (accept(drop)) {
        return { at, shiftMs: Math.round(drop * 60000) };
      }
    }
    prevTime = probe;
    prevOffset = curOffset;
    if (probe === maxEnd) break;
  }
  return null;
}

function createCronCursor(expr: string, timezone: string, start: number, end?: number) {
  const makeSequence = (from: number, capEnd?: number) => {
    const effectiveEnd =
      end !== undefined && capEnd !== undefined ? Math.min(end, capEnd) : (capEnd ?? end);
    return CronExpressionParser.parse(expr, {
      tz: timezone,
      currentDate: new Date(from),
      ...(effectiveEnd !== undefined ? { endDate: new Date(effectiveEnd) } : {}),
    });
  };

  let pendingBridge: { at: number; shiftMs: number } | null = null;
  let cursor = start;
  const buffered: number[] = [];

  const initFrom = (from: number): ReturnType<typeof CronExpressionParser.parse> => {
    // Cheap proactive check: look at least 48h ahead (and across the bounded window when `end` is
    // provided, e.g. latestCron's 31-day chunks) so non-60-minute fall-backs are bridged before
    // cron-parser either hits its loop limit (<60m) or emits duplicate fold occurrences (>60m).
    const horizon = end !== undefined ? Math.max(from + 2 * DAY_MS, end) : from + 2 * DAY_MS;
    const nearby = findNextFallBack(timezone, from, horizon, needsBridge);
    if (nearby) {
      const preCap = nearby.at - BRIDGE_LEAD_MS - 60000;
      if (end !== undefined && end <= preCap) {
        pendingBridge = null;
        return makeSequence(from);
      }
      if (from < preCap) {
        pendingBridge = nearby;
        return makeSequence(from, preCap);
      }
      if (from < nearby.at + nearby.shiftMs) {
        pendingBridge = nearby;
        return makeSequence(from, from);
      }
    }
    pendingBridge = null;
    return makeSequence(from);
  };

  let sequence = initFrom(start);
  const { fields } = sequence;

  const bridgeTransition = (transition: { at: number; shiftMs: number }): boolean => {
    const scanStart = Math.max(
      Math.floor(cursor / 60000) * 60000 + 60000,
      transition.at - BRIDGE_LEAD_MS,
    );
    const foldEnd = transition.at + transition.shiftMs;
    const scanEnd = end !== undefined ? Math.min(foldEnd, end) : foldEnd;
    const dedupeFold = fields.hour.values.length !== 24;
    for (let m = scanStart; m <= scanEnd; m += 60000) {
      if (!sequence.includesDate(new Date(m))) continue;
      if (
        dedupeFold &&
        m >= transition.at &&
        m < foldEnd &&
        sequence.includesDate(new Date(m - transition.shiftMs))
      ) {
        continue;
      }
      buffered.push(m);
    }
    cursor = scanEnd;
    if (end !== undefined && foldEnd >= end) {
      pendingBridge = null;
      return false;
    }
    sequence = initFrom(foldEnd);
    return true;
  };

  const shiftBuffered = (): number | null => {
    const at = buffered.shift();
    if (at === undefined) return null;
    cursor = at;
    return at;
  };

  const next = (): number | null => {
    const queued = shiftBuffered();
    if (queued !== null) return queued;
    for (;;) {
      if (pendingBridge && cursor >= pendingBridge.at - BRIDGE_LEAD_MS - 60000) {
        const transition = pendingBridge;
        pendingBridge = null;
        const canContinue = bridgeTransition(transition);
        const bridged = shiftBuffered();
        if (bridged !== null) return bridged;
        if (!canContinue) return null;
        continue;
      }
      try {
        const at = sequence.next().getTime();
        cursor = at;
        return at;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message === TIME_SPAN_ERROR) {
          if (pendingBridge) {
            const transition = pendingBridge;
            pendingBridge = null;
            const canContinue = bridgeTransition(transition);
            const bridged = shiftBuffered();
            if (bridged !== null) return bridged;
            if (!canContinue) return null;
            continue;
          }
          return null;
        }
        if (message !== LOOP_LIMIT_ERROR) {
          throw error;
        }
        // Fallback when a distant cron target lands directly on a future sub-hour fall-back day.
        // Only sub-hour fall-backs (<60m) exhaust cron-parser's LOOP_LIMIT; keep this filter
        // narrow so an impossible expression can never loop on a >60m transition.
        const searchEnd = (end ?? cursor + SUB_HOUR_SCAN_HORIZON_MS) + DAY_MS;
        const transition = findNextFallBack(timezone, cursor, searchEnd, causesLoopLimit);
        if (!transition) {
          throw error;
        }
        const canContinue = bridgeTransition(transition);
        const bridged = shiftBuffered();
        if (bridged !== null) return bridged;
        if (!canContinue) return null;
      }
    }
  };

  return { fields, next };
}

export function nextCron(expr: string, timezone: string, after: number) {
  // Same lead as the scan below, so the next run shown and woken for is the one that will fire.
  const cursor = createCronCursor(expr, timezone, after - DST_LEAD_MS);
  for (;;) {
    const at = cursor.next();
    if (at === null) throw new Error(LOOP_LIMIT_ERROR);
    if (at > after) return at;
  }
}

// Forward iteration preserves the library's DST fold de-duplication; prev() does not.
export async function latestCron(
  expr: string,
  timezone: string,
  from: number,
  to: number,
  signal: AbortSignal,
) {
  if (from >= to) return null;
  // Find the newest occupied window, then enumerate forward; dense multi-year downtime is bounded.
  let end = to;
  for (let windows = 0; windows < 64 && end > from; windows++) {
    signal.throwIfAborted();
    const start = Math.max(from, end - (windows < 2 ? DAY_MS : 31 * DAY_MS));
    const found = await forward(expr, timezone, start, end, signal);
    if (found !== null) return found;
    end = start;
  }
  if (end > from) throw new Error("cron_scan_budget");
  return null;
}
async function forward(
  expr: string,
  timezone: string,
  from: number,
  to: number,
  signal: AbortSignal,
) {
  const cursor = createCronCursor(expr, timezone, from - DST_LEAD_MS, to);
  let latest: number | null = null;
  for (let n = 0; ; n++) {
    signal.throwIfAborted();
    if (n >= 250000) throw new Error("cron_scan_budget");
    const at = cursor.next();
    if (at === null) break;
    if (at > from) latest = at;
    if (n % 256 === 0) await setImmediate(undefined, { signal });
  }
  return latest;
}

export class CronInputError extends Error {
  constructor(code: "invalid_cron" | "cron_too_frequent" | "invalid_timezone") {
    super(code);
  }
}

const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

// cron-parser only rejects impossible day/month combinations when a single month is listed;
// multi-month expressions such as `0 9 31 4,6,9,11 *` parse and later hit its iteration limit.
function hasReachableCalendarDay(fields: ReturnType<typeof CronExpressionParser.parse>["fields"]) {
  // Restricted day-of-week combines with day-of-month via OR, so every month still matches.
  if (!fields.dayOfWeek.isWildcard) return true;
  const minDay = Math.min(...fields.dayOfMonth.values.map(Number));
  return fields.month.values.some((month) => (MAX_DAYS_IN_MONTH[Number(month) - 1] ?? 0) >= minDay);
}

export async function validateCron(
  expr: string,
  timezone: string,
  minimum: number,
  signal: AbortSignal,
  now = Date.now(),
) {
  if (expr.trim().split(/\s+/).length !== 5 || !/^[\d*,/\-\s]+$/.test(expr))
    throw new CronInputError("invalid_cron");
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new CronInputError("invalid_timezone");
  }
  const cursor = (() => {
    try {
      return createCronCursor(expr, timezone, now);
    } catch {
      throw new CronInputError("invalid_cron");
    }
  })();
  if (!hasReachableCalendarDay(cursor.fields)) throw new CronInputError("invalid_cron");
  const first = (() => {
    try {
      const at = cursor.next();
      if (at === null) throw new CronInputError("invalid_cron");
      return at;
    } catch {
      throw new CronInputError("invalid_cron");
    }
  })();
  // Intra-hour spacing repeats on every selected day. Crossing hours depends on the selected hours.
  const minutes = cursor.fields.minute.values;
  for (let i = 0; i + 1 < minutes.length; i++) {
    const a = Number(minutes[i]);
    const b = Number(minutes[i + 1]);
    if ((b - a) * 60000 < minimum) throw new CronInputError("cron_too_frequent");
  }
  const hours = cursor.fields.hour.values;
  for (let i = 0; i + 1 < hours.length; i++) {
    const gap =
      (Number(hours[i + 1]) - Number(hours[i])) * 60 + Number(minutes[0]) - Number(minutes.at(-1));
    if (gap * 60000 < minimum) throw new CronInputError("cron_too_frequent");
  }
  // Check midnight crossings over eight years, with a fixed enumeration budget.
  const midnightGap =
    (24 + Number(hours[0]) - Number(hours.at(-1))) * 60 +
    Number(minutes[0]) -
    Number(minutes.at(-1));
  if (midnightGap * 60000 < minimum) {
    let previous = first;
    for (let n = 0; n < 300000; n++) {
      signal.throwIfAborted();
      const next = cursor.next();
      if (next === null) break;
      if (next - previous < minimum) throw new CronInputError("cron_too_frequent");
      if (next - now > 8 * 366 * DAY_MS) break;
      previous = next;
      if (n % 256 === 0) await setImmediate(undefined, { signal });
      if (n === 299999) throw new Error("cron_validation_budget");
    }
  }
  await validateClockTransitions(expr, timezone, minimum, signal, now);
  signal.throwIfAborted();
  return first;
}

async function validateClockTransitions(
  expr: string,
  timezone: string,
  minimum: number,
  signal: AbortSignal,
  now: number,
) {
  const formatter = getOffsetFormatter(timezone);
  const offset = (at: number) =>
    formatter.formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
  const end = now + 8 * 366 * DAY_MS;
  let previousOffset = offset(now),
    previousDay = now,
    occurrences = 0;
  // Inspect only occupied windows around actual offset changes; sparse hours/dates stay valid.
  for (let day = now + DAY_MS, n = 0; day <= end; day += DAY_MS, n++) {
    signal.throwIfAborted();
    if (n % 64 === 0) await setImmediate(undefined, { signal });
    const currentOffset = offset(day);
    if (currentOffset !== previousOffset) {
      const cursor = createCronCursor(expr, timezone, previousDay - DAY_MS, day + DAY_MS);
      let previous: number | null = null;
      for (;;) {
        signal.throwIfAborted();
        if (++occurrences > 300000) throw new Error("cron_validation_budget");
        const at = cursor.next();
        if (at === null) break;
        if (previous !== null && at - previous < minimum)
          throw new CronInputError("cron_too_frequent");
        previous = at;
        if (occurrences % 256 === 0) await setImmediate(undefined, { signal });
      }
    }
    previousOffset = currentOffset;
    previousDay = day;
  }
}

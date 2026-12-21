import { describe, expect, it } from "vitest";
import { CronInputError, latestCron, nextCron, validateCron } from "./cron.ts";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const FIVE_MINUTES = 5 * 60_000;

async function expectCronError(
  expr: string,
  timezone: string,
  code: "invalid_cron" | "cron_too_frequent" | "invalid_timezone",
  now = NOW,
) {
  let caught: unknown;
  try {
    await validateCron(expr, timezone, FIVE_MINUTES, AbortSignal.timeout(5_000), now);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CronInputError);
  expect((caught as Error).message).toBe(code);
}

describe("validateCron", () => {
  it("rejects impossible multi-month day-of-month expressions with CronInputError", async () => {
    for (const [expr, timezone] of [
      ["0 9 31 4,6,9,11 *", "UTC"],
      ["0 9 31 4,6,9,11 *", "America/New_York"],
      ["0 9 31 2,4 *", "UTC"],
      ["0 9 31 2,4,6,9,11 *", "UTC"],
      ["0 9 31 4-6/2 *", "UTC"],
      ["0,59 0,23 31 4,6 *", "UTC"],
      ["0,2 9 31 4,6 *", "UTC"],
      ["0 9 30 2 *", "UTC"],
    ] as const) {
      await expectCronError(expr, timezone, "invalid_cron");
    }
  });

  it("accepts multi-month expressions that match at least one calendar day or weekday", async () => {
    expect(
      await validateCron("0 9 30 2,4 *", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2027-04-30T09:00:00.000Z"));
    expect(
      await validateCron("0 9 30,31 2,4 *", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2027-04-30T09:00:00.000Z"));
    expect(
      await validateCron("0 9 31 1,4 *", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2027-01-31T09:00:00.000Z"));
    expect(
      await validateCron("0 9 29 2 *", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2028-02-29T09:00:00.000Z"));
    expect(
      await validateCron(
        "0 9 29 2 *",
        "UTC",
        FIVE_MINUTES,
        AbortSignal.timeout(5_000),
        Date.parse("2096-03-01T00:00:00.000Z"),
      ),
    ).toBe(Date.parse("2104-02-29T09:00:00.000Z"));
    // Restricted day-of-week combines with day-of-month via OR in cron.
    expect(
      await validateCron("0 9 31 4,6,9,11 1", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2027-04-05T09:00:00.000Z"));
    expect(
      await validateCron("0 9 31 4,6 0-6", "UTC", FIVE_MINUTES, AbortSignal.timeout(5_000), NOW),
    ).toBe(Date.parse("2027-04-01T09:00:00.000Z"));
  });

  it("still enforces minimum spacing across midnight and DST transitions", async () => {
    await expectCronError("0,2 9 * * *", "UTC", "cron_too_frequent");
    await expectCronError("0,58 0,23 * * *", "UTC", "cron_too_frequent");
    await expectCronError("2,59 1,3 * * *", "America/New_York", "cron_too_frequent");
    await expectCronError("0 9 * * *", "Invalid/Zone", "invalid_timezone");

    // Non-consecutive weekdays never trigger the midnight gap.
    expect(
      await validateCron(
        "0,58 0,23 * * 1,3,5",
        "UTC",
        FIVE_MINUTES,
        AbortSignal.timeout(5_000),
        NOW,
      ),
    ).toBe(Date.parse("2026-12-09T23:00:00.000Z"));
  });

  it("validates and schedules across Australia/Lord_Howe 30-minute fall-back (#84)", async () => {
    const expected = Date.parse("2027-04-03T15:45:00.000Z"); // 2027-04-04 02:15+10:30
    for (const time of ["10:00", "13:59", "14:29", "14:30", "15:01"]) {
      const now = Date.parse(`2027-04-03T${time}:00.000Z`);
      expect(
        await validateCron(
          "15 2 * * *",
          "Australia/Lord_Howe",
          FIVE_MINUTES,
          AbortSignal.timeout(5_000),
          now,
        ),
      ).toBe(expected);
      expect(nextCron("15 2 * * *", "Australia/Lord_Howe", now)).toBe(expected);
    }

    // Even months ahead, a cron landing on the Lord Howe fall-back day must not hit loop limit.
    expect(
      await validateCron(
        "15 2 4 4 *",
        "Australia/Lord_Howe",
        FIVE_MINUTES,
        AbortSignal.timeout(5_000),
        Date.parse("2026-12-20T00:00:00.000Z"),
      ),
    ).toBe(expected);

    // Impossible dates in Lord Howe still fail cleanly with invalid_cron.
    await expectCronError("0 9 31 4,6,9,11 *", "Australia/Lord_Howe", "invalid_cron");

    // Daily 01:45 falls inside the 30-minute fold (01:30–02:00) and should fire once.
    const foldTicks: number[] = [];
    const start = Date.parse("2027-04-03T13:55:00.000Z");
    const end = Date.parse("2027-04-03T16:00:00.000Z");
    for (let t = start; t < end; t += 60_000) {
      const hit = await latestCron(
        "45 1 * * *",
        "Australia/Lord_Howe",
        t,
        t + 60_000,
        AbortSignal.timeout(5_000),
      );
      if (hit !== null) foldTicks.push(hit);
    }
    expect(foldTicks).toEqual([Date.parse("2027-04-03T14:45:00.000Z")]);

    // A poll window ending before the transition bridge (e.g. the day before Lord Howe fall-back)
    // must still detect due runs instead of collapsing into an empty sequence.
    const dayBeforeFrom = Date.parse("2027-04-02T21:59:00.000Z"); // 2027-04-03 08:59+11:00
    const dayBeforeDue = dayBeforeFrom + 60_000; // 2027-04-03 09:00+11:00
    expect(nextCron("0 9 * * *", "Australia/Lord_Howe", dayBeforeFrom)).toBe(dayBeforeDue);
    expect(
      await latestCron(
        "0 9 * * *",
        "Australia/Lord_Howe",
        dayBeforeFrom,
        dayBeforeDue,
        AbortSignal.timeout(5_000),
      ),
    ).toBe(dayBeforeDue);

    // Hourly and every-15-minute crons continue across the 30-minute fall-back without error.
    expect(
      nextCron("0 * * * *", "Australia/Lord_Howe", Date.parse("2027-04-03T14:00:00.000Z")),
    ).toBe(Date.parse("2027-04-03T15:30:00.000Z"));
    expect(
      nextCron("*/15 * * * *", "Australia/Lord_Howe", Date.parse("2027-04-03T14:45:00.000Z")),
    ).toBe(Date.parse("2027-04-03T15:00:00.000Z"));
    expect(
      nextCron("*/15 * * * *", "Australia/Lord_Howe", Date.parse("2027-04-03T15:00:00.000Z")),
    ).toBe(Date.parse("2027-04-03T15:15:00.000Z"));
  });

  it("matches single-scan and minute-polling results across New York DST transitions (#82)", async () => {
    for (const [day, expr, startTime, endTime, expectedIso] of [
      ["2026-11-01", "30 1 * * *", "05:29", "06:31", "2026-11-01T05:30:00.000Z"],
      ["2026-03-08", "30 2 * * *", "06:55", "07:31", "2026-03-08T07:30:00.000Z"],
    ] as const) {
      const start = Date.parse(`${day}T${startTime}:00.000Z`);
      const end = Date.parse(`${day}T${endTime}:00.000Z`);
      const single = await latestCron(
        expr,
        "America/New_York",
        start,
        end,
        AbortSignal.timeout(5_000),
      );
      const ticks: number[] = [];
      for (let t = start; t < end; t += 60_000) {
        const hit = await latestCron(
          expr,
          "America/New_York",
          t,
          t + 60_000,
          AbortSignal.timeout(5_000),
        );
        if (hit !== null) ticks.push(hit);
      }
      expect(single).toBe(Date.parse(expectedIso));
      expect(ticks).toEqual([Date.parse(expectedIso)]);
    }
  });
});

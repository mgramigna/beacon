import { expect, it } from "@effect/vitest";
import { Daylight } from "../src/daylight.ts";

const boston = { latitude: 42.3601, longitude: -71.0589 };

const at = (iso: string) => Date.parse(iso) / 1000;

const day = (start: string, hours = 24) =>
  Daylight.intervals(boston.latitude, boston.longitude, at(start), at(start) + hours * 3600);

// Published USNO times for Boston, rounded to the minute. Minute sampling
// lands within two minutes of them.
for (const [label, start, sunrise, sunset] of [
  ["winter", "2026-12-10T05:00:00Z", "2026-12-10T12:03:00Z", "2026-12-10T21:12:00Z"],
  ["summer", "2026-06-21T04:00:00Z", "2026-06-21T09:07:00Z", "2026-06-22T00:25:00Z"],
] as const) {
  it(`matches Boston ${label} sunrise and sunset`, () => {
    const intervals = day(start);
    expect(intervals).toHaveLength(1);
    expect(Math.abs((intervals[0]?.startAt ?? 0) - at(sunrise))).toBeLessThanOrEqual(120);
    expect(Math.abs((intervals[0]?.endAt ?? 0) - at(sunset))).toBeLessThanOrEqual(120);
  });
}

it("returns ascending disjoint intervals clipped to the requested span", () => {
  // 15:00 to 15:00 two days later, Eastern: starts and ends in daylight.
  const intervals = day("2026-12-10T20:00:00Z", 48);
  expect(intervals).toHaveLength(3);
  expect(intervals[0]?.startAt).toBe(at("2026-12-10T20:00:00Z"));
  expect(intervals.at(-1)?.endAt).toBe(at("2026-12-12T20:00:00Z"));

  for (const [index, interval] of intervals.entries()) {
    expect(interval.startAt).toBeLessThan(interval.endAt);
    expect(interval.startAt).toBeGreaterThan(intervals[index - 1]?.endAt ?? -Infinity);
  }
});

it("covers polar night and polar day", () => {
  const utqiagvik = { latitude: 71.29, longitude: -156.79 };
  const winter = at("2026-12-21T00:00:00Z");
  const summer = at("2026-06-21T00:00:00Z");

  expect(
    Daylight.intervals(utqiagvik.latitude, utqiagvik.longitude, winter, winter + 48 * 3600),
  ).toEqual([]);
  expect(
    Daylight.intervals(utqiagvik.latitude, utqiagvik.longitude, summer, summer + 48 * 3600),
  ).toEqual([{ startAt: summer, endAt: summer + 48 * 3600 }]);
});

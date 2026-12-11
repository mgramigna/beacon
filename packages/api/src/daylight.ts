/** When the sun is up at the configured forecast point. NWS hourly `isDaytime`
 * follows fixed 6 AM–6 PM forecast blocks rather than sunrise and sunset, so
 * Beacon derives daylight from the sun's computed position instead. */

export interface Interval {
  readonly startAt: number;
  readonly endAt: number;
}

const degrees = Math.PI / 180;

/** Unix seconds at J2000.0 (2000-01-01T12:00:00Z). */
const j2000 = 946_728_000;

/** Standard sunrise/sunset altitude: the upper limb touching the horizon after
 * atmospheric refraction. */
const horizonDegrees = -0.833;

/** Minute resolution keeps a 48-hour scan to a few thousand evaluations. */
const stepSeconds = 60;

/** Low-precision solar position (Astronomical Almanac formulas; roughly one
 * arcminute through 2050), returning altitude in degrees. */
const solarAltitude = (latitude: number, longitude: number, at: number) => {
  const days = (at - j2000) / 86_400;
  const meanLongitude = 280.46 + 0.985_647_4 * days;
  const anomaly = (357.528 + 0.985_600_3 * days) * degrees;

  const eclipticLongitude =
    (meanLongitude + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * degrees;

  const obliquity = (23.439 - 0.000_000_4 * days) * degrees;

  const rightAscension = Math.atan2(
    Math.cos(obliquity) * Math.sin(eclipticLongitude),
    Math.cos(eclipticLongitude),
  );

  const declination = Math.asin(Math.sin(obliquity) * Math.sin(eclipticLongitude));
  const siderealDegrees = 280.460_618_37 + 360.985_647_366_29 * days;
  const hourAngle = (siderealDegrees + longitude) * degrees - rightAscension;

  return (
    Math.asin(
      Math.sin(latitude * degrees) * Math.sin(declination) +
        Math.cos(latitude * degrees) * Math.cos(declination) * Math.cos(hourAngle),
    ) / degrees
  );
};

const isDaylight = (latitude: number, longitude: number, at: number) =>
  solarAltitude(latitude, longitude, at) > horizonDegrees;

/** Ascending, disjoint daylight intervals clipped to [startAt, endAt), at
 * minute resolution. Polar day yields one interval; polar night yields none. */
export const intervals = (
  latitude: number,
  longitude: number,
  startAt: number,
  endAt: number,
): ReadonlyArray<Interval> => {
  const result: Array<Interval> = [];
  let runStart: number | undefined;

  for (let at = startAt; at < endAt; at += stepSeconds) {
    const up = isDaylight(latitude, longitude, at);

    if (up && runStart === undefined) runStart = at;

    if (!up && runStart !== undefined) {
      result.push({ startAt: runStart, endAt: at });
      runStart = undefined;
    }
  }

  if (runStart !== undefined) result.push({ startAt: runStart, endAt });

  return result;
};

export * as Daylight from "./daylight.ts";

import {
  Clock,
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Schedule,
  Schema,
  Scope,
  Stream,
  SynchronizedRef,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { WeatherOutcome, WeatherPeriod } from "./schema.ts";
import { Daylight } from "./daylight.ts";

/** A request-local weather view. Acquisition finishes before the shared snapshot
 * clock is captured; selection is pure and uses that clock. */
export interface Prepared {
  readonly select: (referenceAt: number) => WeatherOutcome;
}

export interface Interface {
  readonly prepare: () => Effect.Effect<Prepared>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/Weather") {}

const nonEmptyText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048));

const validIsoInstant = (value: string) => {
  const match =
    /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-](\d\d):(\d\d))$/.exec(value);

  if (match === null) return false;

  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map(Number);

  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    (offsetHour !== undefined && (offsetHour > 23 || (offsetMinute ?? 0) > 59))
  )
    return false;
  const calendar = new Date(Date.UTC(year, month - 1, day));

  return (
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day &&
    Number.isFinite(Date.parse(value))
  );
};

const isoInstant = Schema.String.check(Schema.makeFilter(validIsoInstant));

const PointsResponse = Schema.Struct({
  properties: Schema.Struct({
    forecastHourly: nonEmptyText,
    forecastGridData: Schema.optionalKey(nonEmptyText),
  }),
});

const GridValues = Schema.Array(
  Schema.Struct({
    validTime: Schema.String.check(Schema.isMaxLength(64)),
    value: Schema.NullOr(Schema.Finite),
  }),
).check(Schema.isMaxLength(500));

/** Only the raw gridpoint layers Beacon reads: NWS apparent temperature, which
 * already folds in wind chill and heat index, and sky cover. Each layer is
 * independent; a missing or malformed one omits only its own field. */
const GridResponse = Schema.Struct({
  properties: Schema.Struct({
    apparentTemperature: Schema.optionalKey(
      Schema.Struct({ uom: Schema.Literal("wmoUnit:degC"), values: GridValues }),
    ).pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
    skyCover: Schema.optionalKey(
      Schema.Struct({ uom: Schema.Literal("wmoUnit:percent"), values: GridValues }),
    ).pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
  }),
});

interface GridLayers {
  readonly apparent?: ReadonlyMap<number, number> | undefined;
  readonly skyCover?: ReadonlyMap<number, number> | undefined;
}

const ForecastResponse = Schema.Struct({
  properties: Schema.Struct({
    updateTime: Schema.optionalKey(isoInstant),
    periods: Schema.Array(
      Schema.Struct({
        startTime: isoInstant,
        endTime: isoInstant,
        temperature: Schema.Int.check(Schema.isBetween({ minimum: -200, maximum: 200 })),
        temperatureUnit: Schema.Literal("F"),
        shortForecast: Schema.optionalKey(Schema.String).pipe(
          Schema.catchDecoding(() => Effect.succeed(Option.none())),
        ),
        probabilityOfPrecipitation: Schema.Struct({
          unitCode: Schema.Literal("wmoUnit:percent"),
          value: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
        }),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
});

export class ConfigurationError extends Schema.TaggedError<ConfigurationError>()(
  "Weather.ConfigurationError",
  {},
) {}

class AcquisitionFailed extends Schema.TaggedError<AcquisitionFailed>()(
  "Weather.AcquisitionFailed",
  {},
) {}

export interface Options {
  readonly latitude: number;
  readonly longitude: number;
  readonly userAgent: string;
}

interface SourceMetadata {
  sourceUpdatedAt?: number;
}

interface Generation {
  readonly checkedAt: number;
  readonly sourceUpdatedAt?: number | undefined;
  readonly periods: ReadonlyArray<WeatherPeriod>;
}

interface State {
  readonly generation?: Generation | undefined;
  readonly forecastUrl?: string | undefined;
  readonly gridUrl?: string | undefined;
  readonly mappingRefreshAt: number;
  readonly forecastRefreshAt: number;
  readonly retryAt: number;
}

const origin = "https://api.weather.gov";

const nominalRefreshSeconds = 30 * 60;

const mappingRefreshSeconds = 24 * 60 * 60;

const staleSeconds = 60 * 60;

const retentionSeconds = 6 * 60 * 60;

/** The complete discovery + forecast + retry path has an eight-second budget. */
const acquisitionDeadlineMillis = 8000;

const maxProviderBytes = 512 * 1024;

/** Raw gridpoint data carries every forecast layer (~300 KB for Boston). */
const maxGridBytes = 1024 * 1024;

/** Supplemental gridpoint data must finish with a margin inside the shared
 * acquisition deadline, so a slow gridpoint never costs the hourly forecast. */
const gridDeadlineMillis = acquisitionDeadlineMillis - 1000;

const retrySchedule = Schedule.exponential("250 millis").pipe(Schedule.upTo({ times: 2 }));

const failedAttemptCooldownSeconds = 30;

const common = {
  provider: "nws" as const,
  units: { temperature: "fahrenheit" as const, precipitation: "percent" as const },
};

const nwsCoordinate = (value: number) => String(Number(value.toFixed(4)));

const validOptions = (options: Options) =>
  Number.isFinite(options.latitude) &&
  options.latitude >= -90 &&
  options.latitude <= 90 &&
  Number.isFinite(options.longitude) &&
  options.longitude >= -180 &&
  options.longitude <= 180 &&
  /^[\x20-\x7e]{5,256}$/.test(options.userAgent) &&
  /(?:@|https?:\/\/)/.test(options.userAgent);

const providerMaxAge = (headers: Readonly<Record<string, string>>, now: number) => {
  const cacheControl = headers["cache-control"] ?? "";
  const match = /(?:^|,)\s*(?:s-maxage|max-age)=(\d+)/i.exec(cacheControl);
  const seconds = match === null ? undefined : Number(match[1]);

  if (seconds !== undefined && Number.isSafeInteger(seconds)) return now + seconds;
  const expires = headers.expires === undefined ? NaN : Date.parse(headers.expires) / 1000;

  return Number.isFinite(expires) && expires > now ? expires : now;
};

const validProviderUrl = (value: string) => {
  try {
    const parsed = new URL(value);

    return parsed.protocol === "https:" && parsed.origin === origin;
  } catch {
    return false;
  }
};

const gridDuration = /^P(?:(\d{1,2})D)?(?:T(?:(\d{1,3})H)?)?$/;

/** Expands NWS gridpoint intervals ("<instant>/PT7H") into whole-UTC-hour
 * integer values converted by `convert`. Any malformed entry, or a converted
 * value outside [minimum, maximum], discards the whole layer. */
const expandLayer = (
  values: typeof GridValues.Type,
  convert: (value: number) => number,
  minimum: number,
  maximum: number,
): ReadonlyMap<number, number> | undefined => {
  const hours = new Map<number, number>();

  for (const { validTime, value } of values) {
    const [instant, duration, extra] = validTime.split("/");

    if (instant === undefined || duration === undefined || extra !== undefined) return undefined;
    const match = gridDuration.exec(duration);

    if (match === null || !validIsoInstant(instant)) return undefined;
    const startAt = Date.parse(instant) / 1000;
    const count = Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0);

    if (!Number.isSafeInteger(startAt) || startAt % 3600 !== 0 || count < 1 || count > 240)
      return undefined;

    if (value === null) continue;
    const converted = Math.round(convert(value));

    if (converted < minimum || converted > maximum) return undefined;

    for (let hour = 0; hour < count; hour++) hours.set(startAt + hour * 3600, converted);
  }

  return hours;
};

const parseGrid = (grid: typeof GridResponse.Type): GridLayers => {
  const { apparentTemperature, skyCover } = grid.properties;

  return {
    apparent:
      apparentTemperature === undefined
        ? undefined
        : expandLayer(apparentTemperature.values, (celsius) => (celsius * 9) / 5 + 32, -200, 200),
    skyCover:
      skyCover === undefined
        ? undefined
        : expandLayer(skyCover.values, (percent) => percent, 0, 100),
  };
};

const parsePeriods = (
  forecast: typeof ForecastResponse.Type,
  checkedAt: number,
  layers: GridLayers,
): Generation => {
  const normalized = forecast.properties.periods.map((item): WeatherPeriod => {
    const startAt = Date.parse(item.startTime) / 1000;
    const feelsLike = layers.apparent?.get(startAt);
    const skyCover = layers.skyCover?.get(startAt);

    const base = {
      startAt,
      endAt: Date.parse(item.endTime) / 1000,
      temperature: item.temperature,
      precipitation: item.probabilityOfPrecipitation.value,
    };

    const felt = feelsLike === undefined ? base : { ...base, feelsLike };

    const summary = item.shortForecast ?? "";
    const rain = /\b(?:rain|drizzle)\b/i.test(summary);
    const snow = /\b(?:snow|flurries)\b/i.test(summary);

    if (rain && snow) return { ...felt, symbol: "mix" };

    if (snow) return { ...felt, symbol: "snow" };

    if (rain) return { ...felt, symbol: "rain" };

    return skyCover === undefined ? felt : { ...felt, skyCover };
  });

  const valid = normalized.every(
    (item, index) =>
      Number.isSafeInteger(item.startAt) &&
      item.startAt % 3600 === 0 &&
      item.endAt === item.startAt + 3600 &&
      (index === 0 || normalized[index - 1]?.endAt === item.startAt),
  );

  const sourceUpdatedMillis =
    forecast.properties.updateTime === undefined
      ? undefined
      : Date.parse(forecast.properties.updateTime);

  const sourceUpdatedAt =
    sourceUpdatedMillis === undefined ? undefined : Math.floor(sourceUpdatedMillis / 1000);

  if (!valid || (sourceUpdatedMillis !== undefined && sourceUpdatedMillis > checkedAt * 1000))
    throw new AcquisitionFailed();

  return { checkedAt, sourceUpdatedAt, periods: normalized };
};

const select = (
  generation: Generation | undefined,
  attemptedAt: number,
  referenceAt: number,
  daylight: (startAt: number, endAt: number) => ReadonlyArray<Daylight.Interval>,
) => {
  if (generation === undefined) {
    return {
      ...common,
      state: "unavailable" as const,
      checkedAt: Math.min(attemptedAt, referenceAt),
      expiresAt: referenceAt,
      periods: [],
    };
  }

  const expiresAt = Math.min(
    generation.checkedAt + retentionSeconds,
    generation.periods.at(-1)?.endAt ?? generation.checkedAt,
  );

  const periods = generation.periods.filter((item) => item.endAt > referenceAt).slice(0, 48);
  const sourceMetadata: SourceMetadata = {};

  if (generation.sourceUpdatedAt !== undefined)
    sourceMetadata.sourceUpdatedAt = generation.sourceUpdatedAt;

  if (referenceAt >= expiresAt || periods.length === 0) {
    return {
      ...common,
      ...sourceMetadata,
      state: "unavailable" as const,
      checkedAt: generation.checkedAt,
      expiresAt: referenceAt,
      periods: [],
    };
  }

  const stale = referenceAt - generation.checkedAt >= staleSeconds;
  const partial = periods.length < 48 || periods.some((item) => item.precipitation === null);
  const spanStart = periods[0]?.startAt ?? referenceAt;
  const spanEnd = periods.at(-1)?.endAt ?? referenceAt;

  return {
    ...common,
    ...sourceMetadata,
    state: stale ? ("stale" as const) : partial ? ("partial" as const) : ("available" as const),
    checkedAt: generation.checkedAt,
    expiresAt,
    periods,
    daylight: daylight(spanStart, spanEnd),
  };
};

/** Production NWS adapter. Caches are deliberately instance-local: cold starts
 * and parallel hosted instances can duplicate requests. Upstream data is
 * refreshed only by an authenticated snapshot request. */
export const layerWithOptions = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (!validOptions(options)) return yield* new ConfigurationError();
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const pointUrl = `${origin}/points/${nwsCoordinate(options.latitude)},${nwsCoordinate(options.longitude)}`;

      const state = yield* SynchronizedRef.make<State>({
        mappingRefreshAt: -Infinity,
        forecastRefreshAt: -Infinity,
        retryAt: -Infinity,
      });

      const requestJson = Effect.fn("Weather.requestJson")(function* (
        url: string,
        maxBytes = maxProviderBytes,
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const bodyScope = yield* Scope.Scope;

            return yield* Effect.scoped(
              Effect.gen(function* () {
                const response = yield* client.execute(
                  HttpClientRequest.get(url).pipe(
                    HttpClientRequest.setHeader("accept", "application/geo+json"),
                    HttpClientRequest.setHeader("user-agent", options.userAgent),
                  ),
                );

                if (response.status !== 200) return yield* new AcquisitionFailed();
                let bytes = 0;
                let body = "";
                const decoder = new TextDecoder("utf-8", { fatal: true });
                const pull = yield* Stream.toPull(response.stream).pipe(Scope.provide(bodyScope));
                yield* Stream.fromPull(Effect.succeed(pull)).pipe(
                  Stream.runForEach((chunk) =>
                    Effect.gen(function* () {
                      bytes += chunk.byteLength;

                      if (bytes > maxBytes) return yield* new AcquisitionFailed();
                      body += yield* Effect.try({
                        try: () => decoder.decode(chunk, { stream: true }),
                        catch: () => new AcquisitionFailed(),
                      });
                    }),
                  ),
                );

                const json = yield* Effect.try({
                  try: () =>
                    Schema.decodeUnknownEffect(Schema.Json)(JSON.parse(body + decoder.decode())),
                  catch: () => new AcquisitionFailed(),
                }).pipe(
                  Effect.flatten,
                  Effect.mapError(() => new AcquisitionFailed()),
                );

                return { json, headers: response.headers };
              }),
            );
          }),
        ).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          // Provider URLs contain configured coordinates and the User-Agent contains
          // identifying contact data; transport spans must never record either.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.mapError(() => new AcquisitionFailed()),
        );
      });

      const acquire = Effect.fn("Weather.acquire")(function* (previous: State) {
        const startedAt = yield* Clock.currentTimeMillis;
        const startedSeconds = Math.floor(startedAt / 1000);
        let forecastUrl = previous.forecastUrl;
        let gridUrl = previous.gridUrl;
        let mappingRefreshAt = previous.mappingRefreshAt;

        if (forecastUrl === undefined || startedSeconds >= mappingRefreshAt) {
          const points = yield* requestJson(pointUrl).pipe(Effect.retry(retrySchedule));

          const decoded = yield* Schema.decodeUnknownEffect(PointsResponse)(points.json, {
            onExcessProperty: "ignore",
          }).pipe(Effect.mapError(() => new AcquisitionFailed()));

          forecastUrl = decoded.properties.forecastHourly;

          if (!validProviderUrl(forecastUrl)) return yield* new AcquisitionFailed();
          const discoveredGridUrl = decoded.properties.forecastGridData;
          // Supplemental gridpoint layers: an absent or unsafe grid URL disables them only.
          gridUrl =
            discoveredGridUrl !== undefined && validProviderUrl(discoveredGridUrl)
              ? discoveredGridUrl
              : undefined;
          mappingRefreshAt = Math.max(
            startedSeconds + mappingRefreshSeconds,
            providerMaxAge(points.headers, startedSeconds),
          );
        }

        if (forecastUrl === undefined) return yield* new AcquisitionFailed();
        const elapsedMillis = (yield* Clock.currentTimeMillis) - startedAt;

        const gridEffect =
          gridUrl === undefined
            ? Effect.succeed<GridLayers>({})
            : requestJson(gridUrl, maxGridBytes).pipe(
                Effect.flatMap((grid) =>
                  Schema.decodeUnknownEffect(GridResponse)(grid.json, {
                    onExcessProperty: "ignore",
                  }),
                ),
                Effect.map(parseGrid),
                Effect.timeoutOrElse({
                  duration: Math.max(0, gridDeadlineMillis - elapsedMillis),
                  orElse: () => Effect.succeed<GridLayers>({}),
                }),
                Effect.orElseSucceed((): GridLayers => ({})),
              );

        const [response, layers] = yield* Effect.all(
          [requestJson(forecastUrl).pipe(Effect.retry(retrySchedule)), gridEffect],
          { concurrency: "unbounded" },
        );

        const forecast = yield* Schema.decodeUnknownEffect(ForecastResponse)(response.json, {
          onExcessProperty: "ignore",
        }).pipe(Effect.mapError(() => new AcquisitionFailed()));

        const checkedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const generation = yield* Effect.try({
          try: () => parsePeriods(forecast, checkedAt, layers),
          catch: () => new AcquisitionFailed(),
        });

        return {
          generation,
          forecastUrl,
          gridUrl,
          mappingRefreshAt,
          forecastRefreshAt: Math.max(
            checkedAt + nominalRefreshSeconds,
            providerMaxAge(response.headers, checkedAt),
          ),
          retryAt: -Infinity,
        } satisfies State;
      });

      const prepare = Effect.fn("Weather.prepare")(function* () {
        const attemptedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const captured = yield* SynchronizedRef.updateAndGetEffect(state, (previous) =>
          Effect.gen(function* () {
            const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);

            if (now < previous.forecastRefreshAt || now < previous.retryAt) return previous;

            return yield* acquire(previous).pipe(
              Effect.timeoutOrElse({
                duration: acquisitionDeadlineMillis,
                orElse: () => Effect.fail(new AcquisitionFailed()),
              }),
              Effect.orElseSucceed(() => ({
                ...previous,
                retryAt: now + failedAttemptCooldownSeconds,
              })),
            );
          }),
        );

        const generation = captured.generation;

        return {
          select: (referenceAt: number): WeatherOutcome =>
            select(generation, attemptedAt, referenceAt, (startAt, endAt) =>
              Daylight.intervals(options.latitude, options.longitude, startAt, endAt),
            ),
        };
      });

      return Service.of({ prepare });
    }),
  );

const latitudeConfig = Config.Number("WEATHER_LATITUDE");

const longitudeConfig = Config.Number("WEATHER_LONGITUDE");

const userAgentConfig = Config.String("NWS_USER_AGENT");

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const latitude = yield* latitudeConfig;
    const longitude = yield* longitudeConfig;
    const userAgent = yield* userAgentConfig;

    return layerWithOptions({ latitude, longitude, userAgent });
  }),
);

export const live = layer.pipe(Layer.provide(FetchHttpClient.layer));

export * as Weather from "./weather.ts";

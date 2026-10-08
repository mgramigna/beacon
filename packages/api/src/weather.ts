import {
  Clock,
  Config,
  Context,
  Effect,
  Layer,
  Schedule,
  Schema,
  Scope,
  Stream,
  SynchronizedRef,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import type { WeatherOutcome, WeatherPeriod } from "./schema.ts";

/** A request-local weather view. Acquisition finishes before the shared snapshot
 * clock is captured; selection is pure and uses that clock. */
export interface Prepared {
  readonly select: (referenceAt: number) => WeatherOutcome;
}

export interface Interface {
  readonly prepare: () => Effect.Effect<Prepared>;
}

export class Service extends Context.Service<Service, Interface>()("beacon/Weather") {}

const period = (
  referenceAt: number,
  hour: number,
  temperature: number,
  precipitation: number | null,
) => {
  const startAt = Math.floor(referenceAt / 3600) * 3600 + hour * 3600;

  return { startAt, endAt: startAt + 3600, temperature, precipitation };
};

const fixture = (state: WeatherOutcome["state"]): Layer.Layer<Service> =>
  Layer.succeed(Service, {
    prepare: Effect.fn(`WeatherFixture.${state}.prepare`)(() =>
      Effect.succeed({
        select: (referenceAt: number): WeatherOutcome => {
          const common = {
            state,
            provider: "nws" as const,
            units: { temperature: "fahrenheit" as const, precipitation: "percent" as const },
            checkedAt: referenceAt - 60,
            expiresAt: referenceAt + (state === "stale" ? 900 : 3600),
          };

          if (state === "unavailable") return { ...common, periods: [] };
          const count = state === "partial" ? 3 : 48;

          return {
            ...common,
            sourceUpdatedAt: referenceAt - (state === "stale" ? 7200 : 600),
            periods: Array.from({ length: count }, (_, index) =>
              period(
                referenceAt,
                index,
                32 + index,
                state === "partial" && index === 1 ? null : (index % 11) * 10,
              ),
            ),
          };
        },
      }),
    ),
  });

export const available = fixture("available");

export const stale = fixture("stale");

export const partial = fixture("partial");

export const unavailable = fixture("unavailable");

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
  properties: Schema.Struct({ forecastHourly: nonEmptyText }),
});

const ForecastResponse = Schema.Struct({
  properties: Schema.Struct({
    updateTime: Schema.optionalKey(isoInstant),
    periods: Schema.Array(
      Schema.Struct({
        startTime: isoInstant,
        endTime: isoInstant,
        temperature: Schema.Int.check(Schema.isBetween({ minimum: -200, maximum: 200 })),
        temperatureUnit: Schema.Literal("F"),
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

const parsePeriods = (forecast: typeof ForecastResponse.Type, checkedAt: number): Generation => {
  const normalized = forecast.properties.periods.map(
    (item): WeatherPeriod => ({
      startAt: Date.parse(item.startTime) / 1000,
      endAt: Date.parse(item.endTime) / 1000,
      temperature: item.temperature,
      precipitation: item.probabilityOfPrecipitation.value,
    }),
  );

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

const select = (generation: Generation | undefined, attemptedAt: number, referenceAt: number) => {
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

  return {
    ...common,
    ...sourceMetadata,
    state: stale ? ("stale" as const) : partial ? ("partial" as const) : ("available" as const),
    checkedAt: generation.checkedAt,
    expiresAt,
    periods,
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

      const requestJson = Effect.fn("Weather.requestJson")(function* (url: string) {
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

                      if (bytes > maxProviderBytes) return yield* new AcquisitionFailed();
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
        let mappingRefreshAt = previous.mappingRefreshAt;

        if (forecastUrl === undefined || startedSeconds >= mappingRefreshAt) {
          const points = yield* requestJson(pointUrl).pipe(Effect.retry(retrySchedule));

          const decoded = yield* Schema.decodeUnknownEffect(PointsResponse)(points.json, {
            onExcessProperty: "ignore",
          }).pipe(Effect.mapError(() => new AcquisitionFailed()));

          const discoveredUrl = decoded.properties.forecastHourly;
          forecastUrl = discoveredUrl;

          const parsed = yield* Effect.try({
            try: () => new URL(discoveredUrl),
            catch: () => new AcquisitionFailed(),
          });

          if (parsed.protocol !== "https:" || parsed.origin !== origin)
            return yield* new AcquisitionFailed();
          mappingRefreshAt = Math.max(
            startedSeconds + mappingRefreshSeconds,
            providerMaxAge(points.headers, startedSeconds),
          );
        }

        if (forecastUrl === undefined) return yield* new AcquisitionFailed();
        const response = yield* requestJson(forecastUrl).pipe(Effect.retry(retrySchedule));

        const forecast = yield* Schema.decodeUnknownEffect(ForecastResponse)(response.json, {
          onExcessProperty: "ignore",
        }).pipe(Effect.mapError(() => new AcquisitionFailed()));

        const checkedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);

        const generation = yield* Effect.try({
          try: () => parsePeriods(forecast, checkedAt),
          catch: () => new AcquisitionFailed(),
        });

        return {
          generation,
          forecastUrl,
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
            select(generation, attemptedAt, referenceAt),
        };
      });

      return Service.of({ prepare });
    }),
  );

const latitudeConfig = Config.number("WEATHER_LATITUDE");

const longitudeConfig = Config.number("WEATHER_LONGITUDE");

const userAgentConfig = Config.string("NWS_USER_AGENT");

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

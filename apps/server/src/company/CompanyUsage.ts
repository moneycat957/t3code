/**
 * Company fork: keeps per-day token totals for every provider turn and reports them to the
 * company usage server. The desktop app writes `<baseDir>/company/activation.json` when a
 * colleague enters an activation code; until then usage is kept locally and sent later.
 *
 * Only counts, provider and model ids leave the machine: never prompts, paths or thread ids.
 *
 * @module CompanyUsage
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";

export const DEFAULT_COMPANY_SERVER_URL = "http://119.28.161.112/t3usage";
const REPORT_INTERVAL = "30 minutes";
const FIRST_REPORT_DELAY = "40 seconds";
const SEND_TIMEOUT = "20 seconds";
const SHUTDOWN_SEND_TIMEOUT = "3 seconds";
const MAX_SEEN_TURNS = 5000;
const KEEP_DAYS = 120;

const COUNTER_FIELDS = [
  "turns",
  "inputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
] as const;
type CounterField = (typeof COUNTER_FIELDS)[number];
type Counts = Record<CounterField, number>;

interface Ledger {
  readonly version: 1;
  /** date (YYYY-MM-DD, local time) -> "provider\nmodel" -> counts */
  readonly days: Record<string, Record<string, Counts>>;
  /** Dates changed since their last successful upload, with a change counter. */
  readonly dirty: Record<string, number>;
  /** Recently counted turn keys, so a replayed turn is not counted twice. */
  readonly seen: ReadonlyArray<string>;
}

interface Activation {
  readonly deviceToken: string;
  readonly serverUrl: string;
}

const emptyLedger = (): Ledger => ({ version: 1, days: {}, dirty: {}, seen: [] });

const emptyCounts = (): Counts => ({
  turns: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toCount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

export function parseLedger(raw: string): Ledger {
  try {
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || data.version !== 1 || !isRecord(data.days)) return emptyLedger();
    const days: Record<string, Record<string, Counts>> = {};
    for (const [date, models] of Object.entries(data.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isRecord(models)) continue;
      const entries: Record<string, Counts> = {};
      for (const [key, counts] of Object.entries(models)) {
        if (!isRecord(counts)) continue;
        const parsed = emptyCounts();
        for (const field of COUNTER_FIELDS) parsed[field] = toCount(counts[field]);
        entries[key] = parsed;
      }
      days[date] = entries;
    }
    const dirty: Record<string, number> = {};
    if (isRecord(data.dirty)) {
      for (const [date, revision] of Object.entries(data.dirty)) {
        if (date in days) dirty[date] = toCount(revision);
      }
    }
    const seen = Array.isArray(data.seen)
      ? data.seen.filter((key): key is string => typeof key === "string").slice(-MAX_SEEN_TURNS)
      : [];
    return { version: 1, days, dirty, seen };
  } catch {
    return emptyLedger();
  }
}

export function parseActivation(raw: string, fallbackServerUrl: string): Activation | undefined {
  try {
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || typeof data.deviceToken !== "string" || data.deviceToken.length < 16) {
      return undefined;
    }
    const serverUrl =
      typeof data.serverUrl === "string" && /^https?:\/\//.test(data.serverUrl)
        ? data.serverUrl
        : fallbackServerUrl;
    return { deviceToken: data.deviceToken, serverUrl: serverUrl.replace(/\/+$/, "") };
  } catch {
    return undefined;
  }
}

// en-CA formats a day as YYYY-MM-DD. Without a time zone it uses the machine's, which is
// what colleagues see as "today".
const DAY_FORMAT = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
const localDayFormat = new Intl.DateTimeFormat("en-CA", DAY_FORMAT);

export function localDateKey(epochMillis: number, timeZone?: string): string {
  const format =
    timeZone === undefined
      ? localDayFormat
      : new Intl.DateTimeFormat("en-CA", { ...DAY_FORMAT, timeZone });
  return format.format(epochMillis);
}

export interface TurnCounts {
  readonly key: string;
  readonly provider: string;
  readonly model: string;
  readonly epochMillis: number;
  readonly counts: Counts;
}

/**
 * Counts what the provider billed for one terminal turn. `otherUsage` holds work the
 * main-agent counters leave out (Claude subagents and compaction); Codex reports its
 * subagents as separate native child turns instead, so adding both never double counts.
 */
export function turnCounts(
  report: ProviderUsageAnalytics.ProviderTurnReport,
  nowMillis: number,
): TurnCounts | undefined {
  const usage = report.providerTurn.turnTokenUsage;
  if (usage === undefined || usage.localCommand === true) return undefined;
  const inputTokens = (usage.inputTokens ?? 0) + (usage.otherUsage?.inputTokens ?? 0);
  const outputTokens = (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  const models = usage.models ?? [];
  const model =
    models.length === 1
      ? models[0]!
      : (report.context?.modelSelection.model ?? models[0] ?? "unknown");
  const finishedAt = report.providerTurn.completedAt ?? report.providerTurn.startedAt;
  return {
    key: `${report.driver}:${String(report.providerTurn.id)}`,
    provider: report.driver,
    model,
    epochMillis: finishedAt === null ? nowMillis : DateTime.toEpochMillis(finishedAt),
    counts: {
      turns: 1,
      inputTokens,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      cacheCreationTokens: usage.cacheCreationTokens ?? 0,
      outputTokens,
      reasoningTokens: usage.reasoningTokens ?? 0,
    },
  };
}

export function addTurn(ledger: Ledger, turn: TurnCounts, nowMillis: number): Ledger | undefined {
  if (ledger.seen.includes(turn.key)) return undefined;
  const date = localDateKey(turn.epochMillis);
  const modelKey = `${turn.provider}\n${turn.model}`;
  const dayEntries = { ...ledger.days[date] };
  const current = dayEntries[modelKey] ?? emptyCounts();
  const next = emptyCounts();
  for (const field of COUNTER_FIELDS) next[field] = current[field] + turn.counts[field];
  dayEntries[modelKey] = next;

  const cutoff = localDateKey(nowMillis - KEEP_DAYS * 86_400_000);
  const days: Record<string, Record<string, Counts>> = {};
  for (const [day, entries] of Object.entries({ ...ledger.days, [date]: dayEntries })) {
    if (day >= cutoff || day in ledger.dirty || day === date) days[day] = entries;
  }
  return {
    version: 1,
    days,
    dirty: { ...ledger.dirty, [date]: (ledger.dirty[date] ?? 0) + 1 },
    seen: [...ledger.seen, turn.key].slice(-MAX_SEEN_TURNS),
  };
}

export const serializeLedger = (ledger: Ledger): string => JSON.stringify(ledger);

export function reportPayload(ledger: Ledger, dates: ReadonlyArray<string>) {
  return dates.flatMap((date) =>
    Object.entries(ledger.days[date] ?? {}).map(([modelKey, counts]) => {
      const [provider = "unknown", model = "unknown"] = modelKey.split("\n");
      return { date, provider, model, ...counts };
    }),
  );
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;

  const companyDir = path.join(config.baseDir, "company");
  const ledgerPath = path.join(companyDir, "usage-ledger.json");
  const activationPath = path.join(companyDir, "activation.json");
  const tempLedgerPath = `${ledgerPath}.tmp`;

  const initial = yield* fs.readFileString(ledgerPath).pipe(
    Effect.map(parseLedger),
    Effect.orElseSucceed(emptyLedger),
  );
  const ledgerRef = yield* Ref.make(initial);
  const lock = yield* Semaphore.make(1);
  const revokedRef = yield* Ref.make(false);

  const persist = Effect.fn("CompanyUsage.persist")(
    function* (ledger: Ledger) {
      yield* fs.makeDirectory(companyDir, { recursive: true });
      yield* fs.writeFileString(tempLedgerPath, serializeLedger(ledger));
      yield* fs.rename(tempLedgerPath, ledgerPath);
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("company usage: failed to save the usage ledger", { cause }),
        ),
      ),
  );

  const record = Effect.fn("CompanyUsage.record")(
    function* (report: ProviderUsageAnalytics.ProviderTurnReport) {
      const now = yield* Clock.currentTimeMillis;
      const turn = turnCounts(report, now);
      if (turn === undefined) return;
      const next = addTurn(yield* Ref.get(ledgerRef), turn, now);
      if (next === undefined) return;
      yield* Ref.set(ledgerRef, next);
      yield* persist(next);
    },
    (effect) =>
      effect.pipe(
        lock.withPermit,
        Effect.catchCause((cause) =>
          Effect.logWarning("company usage: failed to count a turn", { cause }),
        ),
      ),
  );

  const readActivation = fs.readFileString(activationPath).pipe(
    // The desktop app stores the server address with the activation.
    Effect.map((raw) => parseActivation(raw, DEFAULT_COMPANY_SERVER_URL)),
    Effect.orElseSucceed(() => undefined),
  );

  const report = Effect.gen(function* () {
    if (yield* Ref.get(revokedRef)) return;
    const activation = yield* readActivation;
    if (activation === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const snapshot = yield* Ref.get(ledgerRef);
    const dates = [
      ...new Set([
        ...Object.keys(snapshot.dirty),
        localDateKey(now),
        localDateKey(now - 86_400_000),
      ]),
    ].sort();
    const sent = yield* Effect.result(
      HttpClientRequest.post(`${activation.serverUrl}/api/v1/usage`).pipe(
        HttpClientRequest.bearerToken(activation.deviceToken),
        HttpClientRequest.bodyJson({
          appVersion: packageJson.version,
          days: reportPayload(snapshot, dates),
        }),
        Effect.flatMap(httpClient.execute),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeout(SEND_TIMEOUT),
      ),
    );
    if (Result.isFailure(sent)) {
      const error = sent.failure;
      if (
        error._tag === "HttpClientError" &&
        error.reason._tag === "StatusCodeError" &&
        error.reason.response.status === 401
      ) {
        // The desktop app asks for a new activation code on its next start.
        yield* Ref.set(revokedRef, true);
        yield* Effect.logWarning("company usage: this device was removed on the usage server");
      } else {
        yield* Effect.logInfo("company usage: report failed, will retry later", { error });
      }
      return;
    }
    const sentRevisions = snapshot.dirty;
    const current = yield* Ref.get(ledgerRef);
    const dirty = Object.fromEntries(
      Object.entries(current.dirty).filter(([date, revision]) => sentRevisions[date] !== revision),
    );
    if (Object.keys(dirty).length !== Object.keys(current.dirty).length) {
      const next: Ledger = { ...current, dirty };
      yield* Ref.set(ledgerRef, next);
      yield* persist(next);
    }
  }).pipe(
    lock.withPermit,
    Effect.catchCause((cause) => Effect.logWarning("company usage: report crashed", { cause })),
  );

  yield* Effect.sleep(FIRST_REPORT_DELAY).pipe(
    Effect.andThen(Effect.forever(report.pipe(Effect.andThen(Effect.sleep(REPORT_INTERVAL))))),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() => report.pipe(Effect.timeout(SHUTDOWN_SEND_TIMEOUT), Effect.ignore));

  return { record };
});

/**
 * Replaces `ProviderUsageAnalytics.layer` in server.ts: upstream analytics keep working and
 * every terminal provider turn is also counted for the company report.
 */
export const layerProviderTurnAnalytics = Layer.effect(
  ProviderUsageAnalytics.ProviderTurnAnalytics,
  Effect.gen(function* () {
    const upstream = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
    const company = yield* make;
    return {
      runStarted: upstream.runStarted,
      turnCompleted: Effect.fn("CompanyUsage.turnCompleted")(function* (
        report: ProviderUsageAnalytics.ProviderTurnReport,
      ) {
        yield* upstream.turnCompleted(report);
        yield* company.record(report);
      }),
      runSettled: upstream.runSettled,
    };
  }),
).pipe(Layer.provide(ProviderUsageAnalytics.layer));

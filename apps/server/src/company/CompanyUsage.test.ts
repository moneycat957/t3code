import {
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type OrchestrationV2ProviderTurn,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import type { ProviderTurnReport } from "../telemetry/ProviderUsageAnalytics.ts";
import {
  addTurn,
  localDateKey,
  parseActivation,
  parseLedger,
  reportPayload,
  turnCounts,
} from "./CompanyUsage.ts";

// Noon UTC falls on the same calendar day in every time zone from UTC-11 to UTC+11, so the
// expected days hold on CI (UTC) and on colleagues' machines (UTC+8) alike.
const at = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
const DEC_3_NOON = at("2026-12-03T12:00:00Z");
const DEC_3_LATER = at("2026-12-03T14:30:00Z");
const DEC_4_NOON = at("2026-12-04T12:00:00Z");
const JUN_1_NOON = at("2026-06-01T12:00:00Z");

const usage = (input: number, output: number, extra: Partial<TurnTokenUsage> = {}) =>
  ({
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: input,
    outputTokens: output,
    ...extra,
  }) as TurnTokenUsage;

const turn = (
  id: string,
  tokenUsage: TurnTokenUsage | undefined,
  completedAtMillis = DEC_3_NOON,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: DateTime.makeUnsafe(completedAtMillis - 60_000),
  completedAt: DateTime.makeUnsafe(completedAtMillis),
  ...(tokenUsage === undefined ? {} : { turnTokenUsage: tokenUsage }),
});

const report = (
  providerTurn: OrchestrationV2ProviderTurn,
  options: { readonly driver?: string; readonly selectedModel?: string } = {},
): ProviderTurnReport => ({
  driver: options.driver ?? "codex",
  providerTurn,
  ...(options.selectedModel === undefined
    ? {}
    : {
        context: {
          modelSelection: {
            instanceId: ProviderInstanceId.make(options.driver ?? "codex"),
            model: options.selectedModel,
          },
        } as NonNullable<ProviderTurnReport["context"]>,
      }),
});

describe("turnCounts", () => {
  it("adds subagent and compaction usage to the main agent counters", () => {
    const counted = turnCounts(
      report(
        turn(
          "t1",
          usage(1_000, 200, {
            cachedInputTokens: 600,
            cacheCreationTokens: 50,
            reasoningTokens: 80,
            models: ["claude-opus-5-5"],
            otherUsage: { inputTokens: 300, outputTokens: 40 } as TurnTokenUsage["otherUsage"],
          }),
        ),
        { driver: "claudeAgent" },
      ),
      DEC_4_NOON,
    );
    expect(counted).toEqual({
      key: "claudeAgent:t1",
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      epochMillis: DEC_3_NOON,
      counts: {
        turns: 1,
        inputTokens: 1_300,
        cachedInputTokens: 600,
        cacheCreationTokens: 50,
        outputTokens: 240,
        reasoningTokens: 80,
      },
    });
  });

  it("skips turns without billed tokens", () => {
    expect(turnCounts(report(turn("none", undefined)), DEC_4_NOON)).toBeUndefined();
    expect(turnCounts(report(turn("zero", usage(0, 0))), DEC_4_NOON)).toBeUndefined();
    expect(
      turnCounts(report(turn("local", usage(10, 1, { localCommand: true }))), DEC_4_NOON),
    ).toBeUndefined();
  });

  it("prefers the single reported model, then the selected model", () => {
    const single = turnCounts(
      report(turn("a", usage(10, 1, { models: ["gpt-6-sol"] })), { selectedModel: "other" }),
      DEC_4_NOON,
    );
    expect(single?.model).toBe("gpt-6-sol");

    const several = turnCounts(
      report(turn("b", usage(10, 1, { models: ["gpt-6-sol", "gpt-6-mini"] })), {
        selectedModel: "gpt-6-mini",
      }),
      DEC_4_NOON,
    );
    expect(several?.model).toBe("gpt-6-mini");

    const unknown = turnCounts(report(turn("c", usage(10, 1))), DEC_4_NOON);
    expect(unknown?.model).toBe("unknown");
  });

  it("uses the given time zone for the day", () => {
    const lateEvening = at("2026-12-03T17:00:00Z");
    expect(localDateKey(lateEvening, "Asia/Shanghai")).toBe("2026-12-04");
    expect(localDateKey(lateEvening, "UTC")).toBe("2026-12-03");
  });

  it("dates a turn by when it finished", () => {
    expect(
      turnCounts(report(turn("late", usage(5, 1), DEC_3_LATER)), DEC_4_NOON)?.epochMillis,
    ).toBe(DEC_3_LATER);
  });
});

describe("ledger", () => {
  const counted = (id: string, input: number, output: number, when = DEC_3_NOON) =>
    turnCounts(report(turn(id, usage(input, output, { models: ["gpt-6-sol"] }), when)), when)!;

  it("sums turns per day and model, and counts a replayed turn once", () => {
    let ledger = parseLedger("");
    ledger = addTurn(ledger, counted("t1", 100, 10), DEC_3_NOON)!;
    ledger = addTurn(ledger, counted("t2", 50, 5), DEC_3_NOON)!;
    expect(addTurn(ledger, counted("t1", 100, 10), DEC_3_NOON)).toBeUndefined();
    ledger = addTurn(ledger, counted("t3", 7, 1, DEC_4_NOON), DEC_4_NOON)!;

    const dec3 = localDateKey(DEC_3_NOON);
    const dec4 = localDateKey(DEC_4_NOON);
    expect(dec3).toBe("2026-12-03");
    expect(ledger.dirty).toEqual({ [dec3]: 2, [dec4]: 1 });
    expect(reportPayload(ledger, [dec3, dec4])).toEqual([
      {
        date: dec3,
        provider: "codex",
        model: "gpt-6-sol",
        turns: 2,
        inputTokens: 150,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 15,
        reasoningTokens: 0,
      },
      {
        date: dec4,
        provider: "codex",
        model: "gpt-6-sol",
        turns: 1,
        inputTokens: 7,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1,
        reasoningTokens: 0,
      },
    ]);
  });

  it("survives a save and load", () => {
    const ledger = addTurn(parseLedger(""), counted("t1", 100, 10), DEC_3_NOON)!;
    expect(parseLedger(JSON.stringify(ledger))).toEqual(ledger);
  });

  it("drops old uploaded days but keeps old days that were never sent", () => {
    const longAgo = JUN_1_NOON;
    const sent = {
      ...addTurn(parseLedger(""), counted("old", 1, 1, longAgo), longAgo)!,
      dirty: {},
    };
    expect(Object.keys(addTurn(sent, counted("new", 1, 1), DEC_3_NOON)!.days)).toEqual([
      "2026-12-03",
    ]);

    const unsent = addTurn(parseLedger(""), counted("old", 1, 1, longAgo), longAgo)!;
    expect(Object.keys(addTurn(unsent, counted("new", 1, 1), DEC_3_NOON)!.days).toSorted()).toEqual(
      ["2026-06-01", "2026-12-03"],
    );
  });

  it("treats a damaged ledger file as empty", () => {
    expect(parseLedger("{not json")).toEqual({ version: 1, days: {}, dirty: {}, seen: [] });
    expect(parseLedger(JSON.stringify({ version: 2, days: {} })).days).toEqual({});
  });
});

describe("parseActivation", () => {
  const fallback = "http://example.test/t3usage";

  it("needs a device token", () => {
    expect(parseActivation(JSON.stringify({ deviceId: "d" }), fallback)).toBeUndefined();
    expect(parseActivation(JSON.stringify({ deviceToken: "short" }), fallback)).toBeUndefined();
    expect(parseActivation("", fallback)).toBeUndefined();
  });

  it("uses the stored server address, or the built-in one", () => {
    const token = "a".repeat(32);
    expect(
      parseActivation(
        JSON.stringify({ deviceToken: token, serverUrl: "https://usage.example.test/x/" }),
        fallback,
      ),
    ).toEqual({ deviceToken: token, serverUrl: "https://usage.example.test/x" });
    expect(parseActivation(JSON.stringify({ deviceToken: token }), fallback)).toEqual({
      deviceToken: token,
      serverUrl: fallback,
    });
  });
});

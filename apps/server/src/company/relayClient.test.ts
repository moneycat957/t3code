// oxlint-disable effecttsgo/node-builtin-import -- a real HTTP server for the plain promise client
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { afterEach, describe, expect, it } from "@effect/vitest";

import * as RelayClient from "./relayClient.ts";

let server: NodeHttp.Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** Answers each request with the next status, then with 200. */
const serve = async (statuses: ReadonlyArray<number>) => {
  const seen: Array<string> = [];
  server = NodeHttp.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.statusCode = statuses[seen.length] ?? 200;
      seen.push(request.url ?? "");
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    seen,
    connection: { serverUrl: `http://127.0.0.1:${port}`, deviceToken: "t", serverKey: "" },
  };
};
const never = new AbortController().signal;

describe("relayClient", () => {
  it("sends a block again when the connection stalled, but not when it was refused", async () => {
    const stalled = await serve([408]);
    await RelayClient.putChunk(stalled.connection, "p", 0, new Uint8Array(3), never);
    expect(stalled.seen).toHaveLength(2);

    server?.close();
    const refused = await serve([413]);
    await expect(
      RelayClient.putChunk(refused.connection, "p", 0, new Uint8Array(3), never),
    ).rejects.toMatchObject({ status: 413 });
    expect(refused.seen).toHaveLength(1);
  });

  it("starts with one block at a time and then runs a few side by side", async () => {
    let running = 0;
    const together: Array<number> = [];
    const done: Array<number> = [];
    const moved = new Set<number>();
    await RelayClient.eachBlock({
      count: 25,
      transfer: async (index) => {
        together.push(++running);
        await Promise.resolve();
        moved.add(index);
        running -= 1;
      },
      onProgress: (count) => done.push(count),
      signal: never,
    });
    expect(together[0]).toBe(1);
    expect(Math.max(...together)).toBe(4);
    expect(moved.size).toBe(25);
    expect(done).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
    await RelayClient.eachBlock({
      count: 0,
      transfer: () => Promise.reject(new Error("nothing to move")),
      onProgress: () => undefined,
      signal: never,
    });
  });

  it("stops the other blocks when one fails or the person cancels", async () => {
    let stopped = 0;
    const hang = (signal: AbortSignal) =>
      new Promise<void>((_, reject) => {
        const stop = () => {
          stopped += 1;
          reject(signal.reason as Error);
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
    await expect(
      RelayClient.eachBlock({
        count: 10,
        transfer: (index, signal) =>
          index < 3
            ? Promise.resolve()
            : index === 3
              ? Promise.reject(new Error("x"))
              : hang(signal),
        onProgress: () => undefined,
        signal: never,
      }),
    ).rejects.toThrow("x");
    expect(stopped).toBeGreaterThan(0);

    const person = new AbortController();
    const cancelled = RelayClient.eachBlock({
      count: 2,
      transfer: (_, signal) => hang(signal),
      onProgress: () => undefined,
      signal: person.signal,
    });
    person.abort();
    await expect(cancelled).rejects.toThrow();
  });
});

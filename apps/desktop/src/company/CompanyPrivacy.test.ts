import { assert, describe, it } from "@effect/vitest";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";

import { disableUpstreamTelemetry } from "./CompanyPrivacy.ts";

describe("disableUpstreamTelemetry", () => {
  it("turns T3 Code's own telemetry off, even when the user's environment turns it on", () => {
    const env: NodeJS.ProcessEnv = { T3CODE_TELEMETRY_ENABLED: "true" };
    // Guards the variable name: if upstream renames it, this stops passing.
    assert.isTrue(isRelayTracingEnabled(env));

    disableUpstreamTelemetry(env);

    assert.strictEqual(env.T3CODE_TELEMETRY_ENABLED, "false");
    assert.isFalse(isRelayTracingEnabled(env));
  });
});

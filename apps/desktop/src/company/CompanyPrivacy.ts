/**
 * Company build: T3 Code's own product usage data (sent to ingest.t3.codes) and relay traces are
 * always off. Token usage still goes to the company server (apps/server/src/company).
 *
 * Call this when the main bundle loads, before any layer runs. The login-shell discovery copies the
 * environment once and later writes that copy back, deleting variables it did not see, so a value
 * set afterwards would be wiped. The backend, WSL backends (through WSLENV) and the window's relay
 * tracing all read this variable, and the discovery only fills it in when it is unset.
 */
export function disableUpstreamTelemetry(env: NodeJS.ProcessEnv): void {
  env.T3CODE_TELEMETRY_ENABLED = "false";
}

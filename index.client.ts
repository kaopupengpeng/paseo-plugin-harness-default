import type { PluginClientContext } from "@getpaseo/plugin/client";
import { harnessDefaultStatus } from "./shared/contracts.ts";

/** Subscribing asks the daemon to sync the harness defaults; the daemon reports what it pinned. */
export default function contribute(client: PluginClientContext) {
  const handle = client.subscribe(harnessDefaultStatus, {}, (event) => {
    const summary = event.providers.map((entry) => `${entry.provider}=${entry.model ?? entry.outcome}`).join(", ");
    console.log(`[harness-default] ${event.ok ? "synced" : "sync failed"}${summary ? `: ${summary}` : ""}`);
  });
  // A refused subscription (plugin not running, host offline) must not surface as an app error.
  void handle.ready.catch(() => undefined);
  return () => {
    void handle.release();
  };
}

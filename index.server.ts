import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { execCommand } from "@getpaseo/plugin/server";
import { readFile, stat } from "node:fs/promises";
import { harnessDefaultStatus } from "./shared/contracts.ts";
import { createShownStore, shownStatePath } from "./server/state.ts";
import { cooldownScheduler, watchPaths } from "./server/watch.ts";
import {
  fingerprint,
  PLUGIN_ID,
  revertManagedEntries,
  syncHarnessDefaults,
  watchedPaths,
  type ProviderOutcome,
  type SyncDeps,
} from "./server/sync.ts";

type PaseoApi = PluginHandlerContext["paseo"];

/** How long an agent creation waits for a sync before it goes ahead with Paseo's own default. */
const CREATE_SYNC_TIMEOUT_MS = 20_000;
/** How long to wait before retrying after a provider could not be read. */
const ERROR_RETRY_MS = 2 * 60_000;
/** Retries after a failed read. A provider that stays broken stops being re-read on a timer. */
const MAX_RETRIES = 3;
/** The daemon kills a plugin two seconds after asking it to stop, so cleanup stays inside that. */
const CLEANUP_TIMEOUT_MS = 1_800;
/** Bounds how often something that keeps rewriting a watched file can make the plugin re-read it. */
const WATCH_COOLDOWN_MS = 30_000;

function after(ms: number): Promise<false> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function contribute(server: PluginServerContext) {
  const log = (line: string) => console.log(`[harness-default] ${line}`);
  const paths = watchedPaths(process.env);
  const watchGate = cooldownScheduler(WATCH_COOLDOWN_MS);
  const shown = createShownStore(shownStatePath(process.env, PLUGIN_ID));
  let chain: Promise<void> = Promise.resolve();
  let lastFingerprint: string | null = null;
  let retryAfter = 0;
  let lastPaseo: PaseoApi | null = null;
  let lastOutcomes: ProviderOutcome[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempts = 0;
  let stopped = false;

  /** One retry after a failed read, so a transient failure does not leave the defaults stale. */
  const scheduleRetry = (paseo: PaseoApi) => {
    if (retryTimer !== null || stopped || retryAttempts >= MAX_RETRIES) {
      return;
    }
    retryAttempts += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void run(paseo, "retry");
    }, ERROR_RETRY_MS);
    retryTimer.unref?.();
  };

  const deps = (paseo: PaseoApi): SyncDeps => ({
    paseo,
    env: process.env,
    readFile: (path) => readFile(path, "utf8"),
    exists: (path) => stat(path).then(() => true, () => false),
    exec: (command, args, options) =>
      execCommand(command, args, {
        env: options?.env,
        cwd: options?.cwd,
        timeout: options?.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      }),
    log,
    shown,
    shouldApply: () => !stopped,
  });

  /** One sync at a time. Resolves to whether this run completed; a failure is logged, never thrown. */
  const run = (paseo: PaseoApi, reason: string): Promise<boolean> => {
    if (stopped) {
      return Promise.resolve(false);
    }
    lastPaseo = paseo;
    const result = chain.then(async () => {
      try {
        // Read first: a file that changes during the sync then differs from what was recorded,
        // so the next trigger syncs again.
        const before = await fingerprint(deps(paseo), paths);
        const outcomes = await syncHarnessDefaults(deps(paseo));
        if (outcomes.every((outcome) => outcome.outcome !== "error")) {
          lastFingerprint = before;
          retryAfter = 0;
          retryAttempts = 0;
        } else {
          // Some provider could not be read. Nothing is recorded as seen and one retry is
          // scheduled, so the next trigger tries again.
          lastFingerprint = null;
          retryAfter = Date.now() + ERROR_RETRY_MS;
          scheduleRetry(paseo);
        }
        lastOutcomes = outcomes;
        for (const outcome of outcomes) {
          log(`${outcome.provider}: ${outcome.outcome}${outcome.model ? ` ${outcome.model}` : ""} — ${outcome.detail}`);
        }
        return true;
      } catch (error) {
        lastFingerprint = null;
        retryAfter = Date.now() + ERROR_RETRY_MS;
        scheduleRetry(paseo);
        log(`sync failed (${reason}): ${describe(error)}`);
        return false;
      }
    });
    chain = result.then(() => undefined);
    return result;
  };

  // The app subscribes when it loads plugins, before a draft is composed.
  // The handler must not throw: a throw would fail the subscription, and with it the app's
  // evaluation of this plugin.
  server.handle(harnessDefaultStatus, (_input, context) => {
    const { paseo } = context;
    void (async () => {
      let ok = false;
      try {
        ok = await run(paseo, "app");
      } catch (error) {
        log(`sync failed (app): ${describe(error)}`);
      }
      try {
        await context.push({ at: new Date().toISOString(), ok, providers: ok ? lastOutcomes : [] });
      } catch {
        // The subscriber went away while the sync ran.
      }
    })();
    return () => {};
  });

  /** Syncs when a harness config file differs from what the last sync read. Never throws. */
  const syncIfChanged = async (paseo: PaseoApi, reason: string, wait: boolean): Promise<void> => {
    try {
      if (stopped || Date.now() < retryAfter) {
        return;
      }
      const current = await fingerprint(deps(paseo), paths);
      if (current === lastFingerprint) {
        return;
      }
      log(`syncing harness defaults (${reason})`);
      const pending = run(paseo, reason);
      if (!wait) {
        return;
      }
      const done = await Promise.race([pending, after(CREATE_SYNC_TIMEOUT_MS)]);
      if (!done) {
        log(`sync did not finish within ${CREATE_SYNC_TIMEOUT_MS} ms; this agent may use Paseo's own default`);
      }
    } catch (error) {
      log(`${reason} hook failed: ${describe(error)}`);
    }
  };

  // An agent creation waits for the sync, because it runs before Paseo resolves the default
  // model. The hook only reads and reports, and never changes the request.
  const removeCreateHook = server.addHook("agent.create.before", async (_payload, context) => {
    lastPaseo = context.paseo;
    if (context.signal.aborted) {
      return;
    }
    await syncIfChanged(context.paseo, "agent.create.before", true);
  });

  // A running agent's next turn checks the harness configs without waiting, so an installed
  // plugin takes effect without the app or a new agent.
  const removeTurnHook = server.addHook("agent.turn.before", async (_payload, context) => {
    lastPaseo = context.paseo;
    void syncIfChanged(context.paseo, "agent.turn.before", false);
  });

  // With an app open, a change to a harness config should reach the model picker without
  // waiting for the next agent. Reading the file decides; the sync only runs when it differs
  // from what the last sync read. A change during the cooldown is checked when the cooldown
  // ends, so it is not lost.
  const stopWatching = watchPaths(paths, () => {
    const paseo = lastPaseo;
    if (!paseo || stopped || Date.now() < retryAfter) {
      return;
    }
    watchGate.request(() => {
      void fingerprint(deps(paseo), paths)
        .then((current) => {
          if (stopped || current === lastFingerprint) {
            return undefined;
          }
          log("harness config changed; syncing");
          return run(paseo, "file change");
        })
        .catch(() => undefined);
    });
  });

  return async () => {
    stopped = true;
    removeCreateHook();
    removeTurnHook();
    stopWatching();
    watchGate.stop();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const paseo = lastPaseo;
    if (!paseo) {
      // Nothing was synced in this daemon run, so nothing of ours is in the config.
      log("stopped");
      return;
    }
    try {
      // A sync that is already writing finishes first, so the revert sees its entries.
      const reverted = await Promise.race([
        chain.then(() => revertManagedEntries(paseo, shown)),
        after(CLEANUP_TIMEOUT_MS).then(() => null),
      ]);
      if (reverted === null) {
        log("timed out restoring Paseo's defaults; run the plugin once and disable it again");
      } else {
        log(
          reverted.length > 0
            ? `plugin disabled; restored Paseo's default for ${reverted.join(", ")}`
            : "stopped",
        );
      }
    } catch (error) {
      log(`could not restore Paseo's defaults: ${describe(error)}`);
    }
  };
}

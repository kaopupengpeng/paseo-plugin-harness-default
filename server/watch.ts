/**
 * Calls `onChange` after one of `paths` changes. Directories are watched, because editors
 * replace files rather than write them in place.
 */
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

/** Coalesces the burst of events an editor or a config manager makes into one call. */
const DEBOUNCE_MS = 500;

export function watchPaths(paths: readonly string[], onChange: () => void, debounceMs = DEBOUNCE_MS): () => void {
  const namesByDirectory = new Map<string, Set<string>>();
  for (const path of paths) {
    const directory = dirname(path);
    const names = namesByDirectory.get(directory) ?? new Set<string>();
    names.add(basename(path));
    namesByDirectory.set(directory, names);
  }
  const watchers: FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer !== null) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, debounceMs);
    timer.unref?.();
  };
  for (const [directory, names] of namesByDirectory) {
    try {
      watchers.push(
        watch(directory, (_event, name) => {
          if (name !== null && names.has(String(name))) {
            schedule();
          }
        }),
      );
    } catch {
      // No directory or no watcher slot: agent creation still notices the change.
    }
  }
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    for (const watcher of watchers) {
      watcher.close();
    }
  };
}

/**
 * Runs a task at most once per `cooldownMs`. A request that arrives during the cooldown is not
 * dropped: it runs when the cooldown ends, and requests that pile up meanwhile collapse into
 * the latest one.
 */
export function cooldownScheduler(cooldownMs: number): { request(task: () => void): void; stop(): void } {
  let lastRun = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: (() => void) | null = null;
  const fire = () => {
    const task = pending;
    pending = null;
    lastRun = Date.now();
    task?.();
  };
  return {
    request(task) {
      pending = task;
      if (timer !== null) {
        return;
      }
      const wait = lastRun + cooldownMs - Date.now();
      if (wait <= 0) {
        fire();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        fire();
      }, wait);
      timer.unref?.();
    },
    stop() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
    },
  };
}

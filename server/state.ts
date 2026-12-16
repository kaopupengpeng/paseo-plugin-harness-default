/**
 * Remembers, per provider, which `shownModels` order this plugin wrote and what was there
 * before. The record lets the plugin replace its own order when the harness default changes,
 * leave an order changed by hand alone, and put the original back when it is disabled.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ShownRecord {
  /** The order in place before this plugin first wrote one, or null when there was none. */
  original: string[] | null;
  written: string[];
}

export type ShownState = Record<string, ShownRecord>;

export interface ShownStore {
  /** The records on disk; the same object is returned on later calls, so callers may update it. */
  load(): Promise<ShownState>;
  /** Writes the records after the caller changed the object `load` returned. */
  save(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? [...value] : null;
}

export function parseShownState(text: string): ShownState {
  const state: ShownState = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return state;
  }
  const providers = isRecord(parsed) ? parsed.providers : undefined;
  if (!isRecord(providers)) {
    return state;
  }
  for (const [provider, value] of Object.entries(providers)) {
    if (!isRecord(value)) {
      continue;
    }
    const written = stringList(value.written);
    const original = value.original === null ? null : stringList(value.original);
    if (written && (original || value.original === null)) {
      state[provider] = { original: original ?? null, written };
    }
  }
  return state;
}

/** Where the plugin keeps its record: `<PASEO_HOME>/plugin-data/<plugin id>/shown-models.json`. */
export function shownStatePath(env: NodeJS.ProcessEnv, pluginId: string): string {
  return join(env.PASEO_HOME?.trim() || join(homedir(), ".paseo"), "plugin-data", pluginId, "shown-models.json");
}

/** A store backed by one JSON file. Writes are serialized and atomic. */
export function createShownStore(path: string): ShownStore {
  let state: ShownState | null = null;
  let writes: Promise<void> = Promise.resolve();
  return {
    async load() {
      if (state === null) {
        try {
          state = parseShownState(await readFile(path, "utf8"));
        } catch {
          // Missing or unreadable: nothing of ours is recorded.
          state = {};
        }
      }
      return state;
    },
    save() {
      const snapshot = `${JSON.stringify({ version: 1, providers: state ?? {} }, null, 2)}\n`;
      const task = writes.catch(() => undefined).then(async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = `${path}.tmp-${process.pid}`;
        await writeFile(temporary, snapshot, { encoding: "utf8", mode: 0o600 });
        await rename(temporary, path);
      });
      writes = task;
      return task;
    },
  };
}

/** A store that keeps the records in memory only, for tests. */
export function memoryShownStore(initial: ShownState = {}): ShownStore {
  let state: ShownState | null = null;
  return {
    async load() {
      state ??= structuredClone(initial);
      return state;
    },
    async save() {
      // Nothing to persist.
    },
  };
}

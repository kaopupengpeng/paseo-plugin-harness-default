/**
 * Makes Paseo's default model for each provider the model its harness config names.
 *
 * Paseo always resolves a default model and passes it to the harness. Marking the harness's
 * own default in `agents.providers.<id>.additionalModels` makes that model the one Paseo
 * resolves, so the picker shows what a new agent will really run. A model the user picks
 * explicitly is never rewritten.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ShownRecord, ShownState, ShownStore } from "./state.ts";
import {
  claudeSettingsPath,
  codexConfigPath,
  dshWatchedPaths,
  opencodeConfigPaths,
  opencodeProjectPaths,
  opencodeServerDir,
  resolveClaude,
  resolveCodex,
  resolveDshPi,
  resolveDshTui,
  resolveOpencode,
  type HarnessDeps,
  type Resolution,
  type ThinkingDefault,
} from "./harness.ts";

export type PaseoApi = PluginHandlerContext["paseo"];

export const PLUGIN_ID = "paseo-harness-default";
export const MANAGED_DESCRIPTION_PREFIX = "Harness default · ";

/** One `additionalModels` entry. The index signature matches the protocol's passthrough object. */
export interface ModelEntry {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: ModelEntry[];
  [key: string]: unknown;
}

export interface CatalogModel {
  id: string;
  label: string;
  isDefault?: boolean;
  legacy?: boolean;
  thinkingOptions?: readonly { id: string; label: string; [key: string]: unknown }[];
  defaultThinkingOptionId?: string;
}

/** `absent`: the provider is not configured, disabled or not installed, so nothing is synced. */
export type OutcomeKind = "pinned" | "already" | "cleared" | "skipped" | "error" | "absent";

export interface ProviderOutcome {
  provider: string;
  outcome: OutcomeKind;
  model: string | null;
  detail: string;
}

export interface SyncDeps extends HarnessDeps {
  paseo: PaseoApi;
  log(line: string): void;
  /** Remembers which `shownModels` order the plugin wrote, so it can replace or undo it. */
  shown?: ShownStore;
  /** False once the plugin is stopping; a sync in flight then leaves the config alone. */
  shouldApply?(): boolean;
}

export function isManagedEntry(entry: ModelEntry): boolean {
  return typeof entry.description === "string" && entry.description.startsWith(MANAGED_DESCRIPTION_PREFIX);
}

export interface ProviderPlan {
  /** The `additionalModels` list to write, or null to leave the provider alone. */
  entries: ModelEntry[] | null;
  outcome: ProviderOutcome;
  /**
   * The model that should lead the picker's list: null when none should, undefined when the
   * order must be left alone.
   */
  lead?: string | null;
}

/**
 * The fields `agents.providers.<id>.additionalModels` keeps when the config is saved; anything
 * else is dropped on disk. The daemon derives `defaultThinkingOptionId` from the option marked
 * `isDefault`, so it is never written.
 */
export function persistedEntry(entry: ModelEntry): ModelEntry {
  const persisted: ModelEntry = { id: entry.id, label: entry.label };
  if (typeof entry.description === "string") {
    persisted.description = entry.description;
  }
  if (typeof entry.isDefault === "boolean") {
    persisted.isDefault = entry.isDefault;
  }
  if (Array.isArray(entry.thinkingOptions)) {
    persisted.thinkingOptions = entry.thinkingOptions.map((option) => persistedEntry(option));
  }
  return persisted;
}

function sameEntries(left: readonly ModelEntry[], right: readonly ModelEntry[]): boolean {
  return isDeepStrictEqual(left.map(persistedEntry), right.map(persistedEntry));
}

/**
 * The thinking options to write for a model, or null to leave the provider's own. The provider's
 * options are kept as they are; the harness's level is marked as the default, and added only
 * when the model declares the capability it needs.
 */
export function planThinking(
  model: CatalogModel,
  thinking: ThinkingDefault | undefined,
): { thinkingOptions: ModelEntry[] } | null {
  if (!thinking) {
    return null;
  }
  const existing = (model.thinkingOptions ?? []).map((option) => ({ ...option }));
  if (existing.some((option) => option.id === thinking.id)) {
    if (model.defaultThinkingOptionId === thinking.id) {
      return null;
    }
    return { thinkingOptions: existing.map((option) => ({ ...option, isDefault: option.id === thinking.id })) };
  }
  if (!thinking.capability || !thinking.declared?.includes(thinking.capability)) {
    return null;
  }
  return {
    thinkingOptions: [
      ...existing.map((option) => ({ ...option, isDefault: false })),
      { id: thinking.id, label: thinking.label, isDefault: true },
    ],
  };
}

/**
 * What one provider's `additionalModels` should be. Entries this plugin did not write are kept;
 * entries it wrote are replaced by the harness's current default, or dropped when the harness
 * names none. A default set in config.json by hand outranks the harness.
 */
export function planProviderUpdate(input: {
  provider: string;
  models: readonly CatalogModel[];
  current?: readonly ModelEntry[];
  resolution: Resolution;
}): ProviderPlan {
  const { provider, models, resolution } = input;
  const current = [...(input.current ?? [])];
  const foreign = current.filter((entry) => !isManagedEntry(entry));
  const managed = current.filter(isManagedEntry);
  const outcome = (kind: OutcomeKind, model: string | null, detail: string): ProviderOutcome => ({
    provider,
    outcome: kind,
    model,
    detail,
  });

  const explicit = foreign.find((entry) => entry.isDefault === true);
  if (explicit) {
    // A default the user set in config.json outranks the harness; drop what this plugin pinned.
    const detail = `config.json sets ${explicit.id} as the default`;
    return sameEntries(foreign, current)
      ? { entries: null, outcome: outcome("already", explicit.id, detail), lead: explicit.id }
      : { entries: foreign, outcome: outcome("cleared", explicit.id, detail), lead: explicit.id };
  }
  if (resolution.kind === "error") {
    return { entries: null, outcome: outcome("error", null, resolution.message) };
  }
  if (resolution.kind === "none") {
    return sameEntries(foreign, current)
      ? { entries: null, outcome: outcome("already", null, resolution.reason), lead: null }
      : { entries: foreign, outcome: outcome("cleared", null, resolution.reason), lead: null };
  }

  const model = models.find((candidate) => candidate.id === resolution.id);
  if (!model) {
    // A model the provider no longer lists cannot run. Leaving an earlier pin in place would
    // keep new agents on a model the harness no longer names.
    const detail = `${resolution.source} names a model ${provider} does not list`;
    return managed.length === 0
      ? { entries: null, outcome: outcome("skipped", resolution.id, detail), lead: null }
      : { entries: foreign, outcome: outcome("cleared", resolution.id, detail), lead: null };
  }
  const catalogDefault = models.find((candidate) => candidate.isDefault)?.id ?? models[0]?.id;
  const wanted = resolution.thinking;
  let thinking = planThinking(model, wanted);
  const pinned = managed.find((entry) => entry.id === model.id);
  if (thinking === null && wanted && pinned?.thinkingOptions && model.defaultThinkingOptionId === wanted.id) {
    // The catalog already shows what an earlier sync wrote; keep the entry as it is, so the
    // next sync does not drop the options and the one after add them again.
    thinking = { thinkingOptions: pinned.thinkingOptions };
  }
  const effort = wanted
    ? thinking === null && model.defaultThinkingOptionId !== wanted.id
      ? `; effort ${wanted.id} not offered, thinking left alone`
      : `; effort ${wanted.id}`
    : "";
  const detail = [resolution.source, effort.replace(/^; /, ""), resolution.note].filter(Boolean).join("; ");
  if (managed.length === 0 && catalogDefault === model.id && thinking === null) {
    return { entries: null, outcome: outcome("already", model.id, detail), lead: model.id };
  }
  const entries = [
    ...foreign,
    persistedEntry({
      id: model.id,
      label: model.label,
      description: `${MANAGED_DESCRIPTION_PREFIX}${resolution.source}`,
      isDefault: true,
      ...(thinking ?? {}),
    }),
  ];
  return sameEntries(entries, current)
    ? { entries: null, outcome: outcome("already", model.id, detail), lead: model.id }
    : { entries, outcome: outcome("pinned", model.id, detail), lead: model.id };
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * The `shownModels` order that puts `lead` first. The app's picker shows these rows in this
 * order and folds everything else, so the provider's older models stay folded.
 */
export function leadOrder(models: readonly CatalogModel[], lead: string): string[] {
  const current = models.filter((model) => model.legacy !== true).map((model) => model.id);
  return [lead, ...current.filter((id) => id !== lead)];
}

export interface ShownPlan {
  /** The `shownModels` list to write, or null to leave the provider's order alone. */
  shownModels: string[] | null;
  /** The record to store; undefined leaves the stored record alone, null removes it. */
  record?: ShownRecord | null;
}

/**
 * What one provider's `shownModels` should be. An order the plugin wrote is replaced when the
 * default changes and put back when there is no default to lead. An order that was set or
 * changed by hand is left alone.
 */
export function planShownOrder(input: {
  models: readonly CatalogModel[];
  lead: string | null | undefined;
  current?: readonly string[];
  record?: ShownRecord;
}): ShownPlan {
  const { models, lead, record } = input;
  const current = input.current && input.current.length > 0 ? [...input.current] : null;
  if (lead === undefined) {
    return { shownModels: null };
  }
  if (record && current === null) {
    // The order the plugin wrote is gone; someone removed it.
    return { shownModels: null, record: null };
  }
  const ours = record !== undefined && current !== null && sameList(current, record.written);
  if (lead === null) {
    if (!record) {
      return { shownModels: null };
    }
    return ours ? { shownModels: record.original ?? [], record: null } : { shownModels: null, record: null };
  }
  if (current !== null && !ours) {
    return record ? { shownModels: null, record: null } : { shownModels: null };
  }
  const shown = leadOrder(models, lead);
  if (current !== null && sameList(current, shown)) {
    return { shownModels: null };
  }
  return { shownModels: shown, record: { original: record ? record.original : current, written: shown } };
}

interface ProviderSpec {
  provider: string;
  resolve(deps: HarnessDeps): Promise<Resolution>;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  { provider: "claude", resolve: resolveClaude },
  { provider: "codex", resolve: resolveCodex },
  { provider: "opencode", resolve: resolveOpencode },
  { provider: "dsh-pi", resolve: resolveDshPi },
  { provider: "dsh-tui", resolve: resolveDshTui },
];

/** DSH providers whose model list comes from a mutable profile rather than a fixed catalog. */
export const DSH_PROVIDERS = ["dsh-pi", "dsh-tui"] as const;

/**
 * Refresh Paseo's DSH provider catalogs before reading them. DSH profiles name their
 * models, and a gateway like magpie can rewrite them without the `dsh` binary changing,
 * so a cached catalog could list model ids that DSH no longer accepts.
 */
export async function refreshDshCatalogs(deps: SyncDeps): Promise<void> {
  try {
    await deps.paseo.providers.refresh({ providers: [...DSH_PROVIDERS] });
  } catch (error) {
    deps.log(`could not refresh DSH model lists: ${message(error)}`);
  }
}

/** The files whose contents decide the harness defaults. */
export function watchedPaths(env: NodeJS.ProcessEnv): string[] {
  return [
    claudeSettingsPath(env),
    codexConfigPath(env),
    ...opencodeConfigPaths(env),
    ...opencodeProjectPaths(opencodeServerDir(env)),
    ...dshWatchedPaths(env),
  ];
}

export async function fingerprint(deps: HarnessDeps, paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (path) => {
      try {
        return createHash("sha256").update(await deps.readFile(path)).digest("hex");
      } catch {
        return "missing";
      }
    }),
  );
  return parts.join("\n");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A provider Paseo will not list models for until its configuration or installation changes. */
function isAbsent(text: string): boolean {
  const trimmed = text.trim();
  return /is not configured$|is disabled$/.test(trimmed) || /^Unknown provider: /.test(trimmed);
}

export async function syncHarnessDefaults(deps: SyncDeps): Promise<ProviderOutcome[]> {
  const { paseo } = deps;
  await refreshDshCatalogs(deps);
  const state: ShownState = (await deps.shown?.load()) ?? {};
  let stateChanged = false;
  // Each provider is patched as soon as it is read, so one slow provider does not hold back
  // the others.
  const outcomes = await Promise.all(
    PROVIDERS.map(async (spec): Promise<ProviderOutcome> => {
      let models: CatalogModel[];
      try {
        const listed = await paseo.providers.listModels(spec.provider);
        if (listed.error) {
          throw new Error(listed.error);
        }
        models = listed.models ?? [];
      } catch (error) {
        const text = message(error);
        return {
          provider: spec.provider,
          outcome: isAbsent(text) ? "absent" : "error",
          model: null,
          detail: isAbsent(text) ? text : `model list unavailable: ${text}`,
        };
      }
      const resolution = await spec
        .resolve(deps)
        .catch((error): Resolution => ({ kind: "error", message: message(error) }));
      // Read this provider's entries again right before planning, so an entry the user or the
      // app changed while the sync ran is not overwritten.
      let entry: { additionalModels?: ModelEntry[]; shownModels?: string[] } | undefined;
      try {
        entry = (await paseo.config.get()).config.providers?.[spec.provider];
      } catch (error) {
        return {
          provider: spec.provider,
          outcome: "error",
          model: null,
          detail: `could not read the config: ${message(error)}`,
        };
      }
      const plan = planProviderUpdate({ provider: spec.provider, models, current: entry?.additionalModels, resolution });
      const shown = planShownOrder({ models, lead: plan.lead, current: entry?.shownModels, record: state[spec.provider] });
      const providerPatch: { additionalModels?: ModelEntry[]; shownModels?: string[] } = {};
      if (plan.entries) {
        providerPatch.additionalModels = plan.entries;
      }
      if (shown.shownModels) {
        providerPatch.shownModels = shown.shownModels;
      }
      if (!(deps.shouldApply?.() ?? true)) {
        return plan.outcome;
      }
      if (Object.keys(providerPatch).length > 0) {
        try {
          await paseo.config.patch({ providers: { [spec.provider]: providerPatch } });
        } catch (error) {
          return { provider: spec.provider, outcome: "error", model: plan.outcome.model, detail: `could not save: ${message(error)}` };
        }
      }
      if (shown.record !== undefined) {
        if (shown.record === null) {
          delete state[spec.provider];
        } else {
          state[spec.provider] = shown.record;
        }
        stateChanged = true;
      }
      return plan.outcome;
    }),
  );
  if (stateChanged) {
    try {
      await deps.shown?.save();
    } catch (error) {
      deps.log(`could not record the model order: ${message(error)}`);
    }
  }
  return outcomes;
}

/**
 * Drops what this plugin wrote, but only when the plugin is being disabled or removed. A daemon
 * restart or a plugin reload keeps it, so the defaults survive both.
 */
export async function revertManagedEntries(paseo: PaseoApi, shown?: ShownStore): Promise<string[]> {
  const { config } = await paseo.config.get();
  const self = config.plugins?.[PLUGIN_ID] as { enabled?: boolean } | undefined;
  if (self && self.enabled !== false) {
    return [];
  }
  const state: ShownState = (await shown?.load()) ?? {};
  const patch: Record<string, { additionalModels?: ModelEntry[]; shownModels?: string[] }> = {};
  const restored: string[] = [];
  for (const provider of new Set([...Object.keys(config.providers ?? {}), ...Object.keys(state)])) {
    const entry = config.providers?.[provider];
    const current = [...(entry?.additionalModels ?? [])];
    const kept = current.filter((model) => !isManagedEntry(model));
    const next: { additionalModels?: ModelEntry[]; shownModels?: string[] } = {};
    if (kept.length !== current.length) {
      next.additionalModels = kept;
    }
    const record = state[provider];
    // An order changed by hand since is the user's; only the one the plugin wrote is put back.
    if (record && entry?.shownModels && sameList(entry.shownModels, record.written)) {
      next.shownModels = record.original ?? [];
    }
    if (Object.keys(next).length > 0) {
      patch[provider] = next;
      restored.push(provider);
    }
  }
  if (Object.keys(patch).length > 0) {
    await paseo.config.patch({ providers: patch });
  }
  if (shown) {
    for (const provider of Object.keys(state)) {
      delete state[provider];
    }
    await shown.save();
  }
  return restored;
}

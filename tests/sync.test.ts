import assert from "node:assert/strict";
import test from "node:test";
import {
  fingerprint,
  isManagedEntry,
  leadOrder,
  persistedEntry,
  planProviderUpdate,
  planShownOrder,
  planThinking,
  PLUGIN_ID,
  revertManagedEntries,
  syncHarnessDefaults,
  watchedPaths,
  type CatalogModel,
  type ModelEntry,
  type PaseoApi,
  type SyncDeps,
} from "../server/sync.ts";
import type { Resolution } from "../server/harness.ts";
import { memoryShownStore } from "../server/state.ts";
import { fakeDeps } from "./fake.ts";

const MANAGED: ModelEntry = {
  id: "harness-model",
  label: "Harness",
  description: "Harness default · /home/u/.claude/settings.json",
  isDefault: true,
};
const FOREIGN: ModelEntry = { id: "user-model", label: "User" };

const CLAUDE_MODELS: CatalogModel[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true },
  { id: "harness-model", label: "Harness" },
];

function managedFor(id: string, label: string, source: string): ModelEntry {
  return { id, label, description: `Harness default · ${source}`, isDefault: true };
}

test("isManagedEntry recognises only this plugin's entries", () => {
  assert.equal(isManagedEntry(MANAGED), true);
  assert.equal(isManagedEntry(FOREIGN), false);
  assert.equal(isManagedEntry({ id: "x", label: "x", description: 7 } as unknown as ModelEntry), false);
});

test("planProviderUpdate pins the harness model when Paseo defaults elsewhere", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    resolution: { kind: "model", id: "harness-model", source: "/home/u/.claude/settings.json" },
  });
  assert.deepEqual(plan.entries, [managedFor("harness-model", "Harness", "/home/u/.claude/settings.json")]);
  assert.deepEqual(plan.outcome, {
    provider: "claude",
    outcome: "pinned",
    model: "harness-model",
    detail: "/home/u/.claude/settings.json",
  });
});

test("planProviderUpdate leaves the provider alone when Paseo already defaults to it", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    resolution: { kind: "model", id: "claude-opus-5-5", source: "s" },
  });
  assert.equal(plan.entries, null);
  assert.equal(plan.outcome.outcome, "already");
});

test("planProviderUpdate writes nothing when the result equals the current list", () => {
  const current = [managedFor("harness-model", "Harness", "/home/u/.claude/settings.json")];
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    current,
    resolution: { kind: "model", id: "harness-model", source: "/home/u/.claude/settings.json" },
  });
  assert.equal(plan.entries, null);
  assert.equal(plan.outcome.outcome, "already");
});

test("planProviderUpdate replaces its own entry when the harness default changes", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: [...CLAUDE_MODELS, { id: "next", label: "Next" }],
    current: [FOREIGN, MANAGED],
    resolution: { kind: "model", id: "next", source: "s" },
  });
  assert.deepEqual(plan.entries, [FOREIGN, managedFor("next", "Next", "s")]);
  assert.equal(plan.outcome.outcome, "pinned");
});

test("planProviderUpdate drops its own entry when the harness names no model", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    current: [FOREIGN, MANAGED],
    resolution: { kind: "none", reason: "names no model" },
  });
  assert.deepEqual(plan.entries, [FOREIGN]);
  assert.deepEqual(plan.outcome, { provider: "claude", outcome: "cleared", model: null, detail: "names no model" });
});

test("planProviderUpdate leaves the provider alone on an error", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    current: [MANAGED],
    resolution: { kind: "error", message: "boom" },
  });
  assert.equal(plan.entries, null);
  assert.deepEqual(plan.outcome, { provider: "claude", outcome: "error", model: null, detail: "boom" });
});

test("planProviderUpdate skips a model the provider does not list", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    resolution: { kind: "model", id: "unknown", source: "s" },
  });
  assert.equal(plan.entries, null);
  assert.equal(plan.outcome.outcome, "skipped");
  assert.equal(plan.outcome.model, "unknown");
});

test("planProviderUpdate lets a default set by hand in config.json win", () => {
  const explicit: ModelEntry = { id: "user-default", label: "User default", isDefault: true };
  const plan = planProviderUpdate({
    provider: "claude",
    models: [...CLAUDE_MODELS, { id: "user-default", label: "User default" }],
    current: [explicit, MANAGED],
    resolution: { kind: "model", id: "harness-model", source: "s" },
  });
  assert.deepEqual(plan.entries, [explicit]);
  assert.equal(plan.outcome.outcome, "cleared");
  const settled = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    current: [explicit],
    resolution: { kind: "model", id: "harness-model", source: "s" },
  });
  assert.equal(settled.entries, null);
  assert.equal(settled.outcome.outcome, "already");
});

test("leadOrder puts the default first and leaves legacy models out", () => {
  const models: CatalogModel[] = [
    { id: "first", label: "First" },
    { id: "legacy-one", label: "Legacy", legacy: true },
    { id: "lead", label: "Lead" },
    { id: "second", label: "Second" },
  ];
  assert.deepEqual(leadOrder(models, "lead"), ["lead", "first", "second"]);
});

test("planShownOrder records the order it writes and replaces it when the default changes", () => {
  const models: CatalogModel[] = [
    { id: "first", label: "First" },
    { id: "second", label: "Second" },
  ];
  const first = planShownOrder({ models, lead: "second" });
  assert.deepEqual(first, {
    shownModels: ["second", "first"],
    record: { original: null, written: ["second", "first"] },
  });
  // A later sync with the same default leaves the order alone.
  assert.deepEqual(planShownOrder({ models, lead: "second", current: ["second", "first"], record: first.record }), {
    shownModels: null,
  });
  const changed = planShownOrder({ models, lead: "first", current: ["second", "first"], record: first.record });
  assert.deepEqual(changed, {
    shownModels: ["first", "second"],
    record: { original: null, written: ["first", "second"] },
  });
});

test("planShownOrder puts the original order back when there is no default to lead", () => {
  const models: CatalogModel[] = [
    { id: "first", label: "First" },
    { id: "second", label: "Second" },
  ];
  const record = { original: ["first", "second"], written: ["second", "first"] };
  assert.deepEqual(planShownOrder({ models, lead: null, current: ["second", "first"], record }), {
    shownModels: ["first", "second"],
    record: null,
  });
  assert.deepEqual(
    planShownOrder({
      models,
      lead: null,
      current: ["second", "first"],
      record: { original: null, written: ["second", "first"] },
    }),
    { shownModels: [], record: null },
  );
});

test("planShownOrder leaves an order changed by hand alone", () => {
  const models: CatalogModel[] = [
    { id: "first", label: "First" },
    { id: "second", label: "Second" },
  ];
  const record = { original: null, written: ["second", "first"] };
  assert.deepEqual(planShownOrder({ models, lead: "second", current: ["first", "second"], record }), {
    shownModels: null,
    record: null,
  });
  assert.deepEqual(planShownOrder({ models, lead: null, current: ["first", "second"], record }), {
    shownModels: null,
    record: null,
  });
  // An order present before the plugin ran is not the plugin's to replace.
  assert.deepEqual(planShownOrder({ models, lead: "second", current: ["first", "second"] }), {
    shownModels: null,
  });
});

test("planShownOrder forgets its record when the order it wrote was removed", () => {
  const models: CatalogModel[] = [{ id: "first", label: "First" }];
  const record = { original: null, written: ["first"] };
  assert.deepEqual(planShownOrder({ models, lead: "first", current: undefined, record }), {
    shownModels: null,
    record: null,
  });
});

interface FakePaseoInput {
  models?: Record<string, CatalogModel[] | Error>;
  providers?: Record<string, { additionalModels?: ModelEntry[]; shownModels?: string[] }>;
  plugins?: Record<string, { enabled?: boolean }>;
}

function fakePaseo(input: FakePaseoInput = {}) {
  type Patch = { providers?: Record<string, { additionalModels?: ModelEntry[]; shownModels?: string[] }> };
  const patches: Patch[] = [];
  // The config the fake serves keeps what was patched, so a second sync sees the first one's work.
  const providers: Record<string, { additionalModels?: ModelEntry[]; shownModels?: string[] }> =
    structuredClone(input.providers ?? {});
  const paseo = {
    config: {
      get: async () => ({
        requestId: "r",
        config: { providers, plugins: input.plugins ?? {} },
      }),
      patch: async (patch: Patch) => {
        patches.push(patch);
        for (const [provider, change] of Object.entries(patch.providers ?? {})) {
          providers[provider] = { ...providers[provider], ...change };
        }
        return { requestId: "r", config: {} };
      },
    },
    providers: {
      refresh: async () => ({ acknowledged: true, requestId: "r" }),
      listModels: async (provider: string) => {
        const models = input.models?.[provider];
        if (models instanceof Error) {
          throw models;
        }
        return { provider, models: models ?? [], fetchedAt: "", requestId: "r" };
      },
    },
  };
  return { paseo: paseo as unknown as PaseoApi, patches };
}

const CLAUDE_FILE = "/home/u/.claude/settings.json";
const CODEX_FILE = "/home/u/.codex/config.toml";

function syncDeps(paseo: PaseoApi, overrides: Partial<SyncDeps> = {}): SyncDeps {
  const base = fakeDeps({
    files: {
      [CLAUDE_FILE]: '{"model":"harness-model"}',
      [CODEX_FILE]: 'model = "codex-default"\n',
    },
    stdout: { debug: '{"model":"magpie/glm"}' },
  });
  return { ...base, paseo, log: () => {}, ...overrides };
}

const SYNC_MODELS: Record<string, CatalogModel[]> = {
  claude: CLAUDE_MODELS,
  codex: [{ id: "codex-default", label: "Codex default", isDefault: true }],
  opencode: [
    { id: "opencode/first", label: "First" },
    { id: "magpie/glm", label: "GLM" },
  ],
};

test("syncHarnessDefaults pins the two providers Paseo overrides and leaves Codex alone", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  // Providers are patched as soon as each is read, so the order of the patches is not fixed.
  assert.deepEqual(
    patches
      .map((patch) => Object.entries(patch.providers ?? {}))
      .flat()
      .sort(([left], [right]) => left.localeCompare(right)),
    [
      [
        "claude",
        {
          additionalModels: [managedFor("harness-model", "Harness", CLAUDE_FILE)],
          shownModels: ["harness-model", "claude-opus-5-5"],
        },
      ],
      // Codex's model already is Paseo's default; only its picker order changes.
      ["codex", { shownModels: ["codex-default"] }],
      [
        "opencode",
        {
          additionalModels: [managedFor("magpie/glm", "GLM", "opencode debug config")],
          shownModels: ["magpie/glm", "opencode/first"],
        },
      ],
    ],
  );
  assert.deepEqual(
    outcomes.map((outcome) => [outcome.provider, outcome.outcome, outcome.model]),
    [
      ["claude", "pinned", "harness-model"],
      ["codex", "already", "codex-default"],
      ["opencode", "pinned", "magpie/glm"],
      ["dsh-pi", "already", null],
      ["dsh-tui", "already", null],
    ],
  );
});

test("syncHarnessDefaults writes nothing on a second run", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  const shown = memoryShownStore();
  await syncHarnessDefaults(syncDeps(paseo, { shown }));
  assert.equal(patches.length, 3);
  patches.length = 0;
  const outcomes = await syncHarnessDefaults(syncDeps(paseo, { shown }));
  assert.deepEqual(patches, []);
  assert.ok(outcomes.every((outcome) => outcome.outcome === "already"));
});

test("syncHarnessDefaults reports a provider it cannot list and still patches the others", async () => {
  const { paseo, patches } = fakePaseo({
    models: { ...SYNC_MODELS, opencode: new Error("not available") },
  });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  const opencode = outcomes.find((outcome) => outcome.provider === "opencode");
  assert.equal(opencode?.outcome, "error");
  assert.match(opencode?.detail ?? "", /not available/);
  assert.equal(patches.length, 2);
  assert.equal(patches.some((patch) => "opencode" in (patch.providers ?? {})), false);
});

test("syncHarnessDefaults writes nothing once the plugin is stopping", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo, { shouldApply: () => false }));
  assert.deepEqual(patches, []);
  assert.equal(outcomes.length, 5);
});

test("syncHarnessDefaults refreshes the DSH model lists before reading them", async () => {
  const { paseo } = fakePaseo({ models: SYNC_MODELS });
  const events: Array<[string, unknown]> = [];
  const refresh = paseo.providers.refresh.bind(paseo.providers);
  paseo.providers.refresh = (async (options) => {
    events.push(["refresh", options?.providers]);
    return refresh(options);
  }) as typeof paseo.providers.refresh;
  const listModels = paseo.providers.listModels.bind(paseo.providers);
  paseo.providers.listModels = (async (provider: string) => {
    if (provider === "dsh-pi" || provider === "dsh-tui") {
      events.push(["list", provider]);
    }
    return listModels(provider);
  }) as typeof paseo.providers.listModels;
  await syncHarnessDefaults(syncDeps(paseo));
  assert.deepEqual(events[0], ["refresh", ["dsh-pi", "dsh-tui"]]);
  assert.deepEqual(
    events.filter(([kind]) => kind === "list").map(([, provider]) => provider).sort(),
    ["dsh-pi", "dsh-tui"],
  );
});

test("syncHarnessDefaults keeps syncing when refreshing the DSH catalogs fails", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  paseo.providers.refresh = (async () => {
    throw new Error("refresh unavailable");
  }) as typeof paseo.providers.refresh;
  const logs: string[] = [];
  const outcomes = await syncHarnessDefaults(syncDeps(paseo, { log: (line) => logs.push(line) }));
  assert.equal(outcomes.find((outcome) => outcome.provider === "claude")?.outcome, "pinned");
  assert.equal(patches.length, 3);
  assert.match(logs.join("\n"), /could not refresh DSH model lists: refresh unavailable/);
});

test("syncHarnessDefaults pins both DSH providers from their DSH profile defaults", async () => {
  const paseoProfile = [
    "- id: agent-default-model",
    "  config:",
    "    provider: magpie",
    "    model: dsh-pi-default",
    "    reasoningEffort: max",
  ].join("\n");
  const acpProfile = paseoProfile.replace("dsh-pi-default", "dsh-tui-default");
  const models: Record<string, CatalogModel[]> = {
    ...SYNC_MODELS,
    "dsh-pi": [
      { id: "other/model", label: "Other" },
      {
        id: "magpie/dsh-pi-default",
        label: "PI",
        thinkingOptions: [{ id: "max", label: "Max", isDefault: false }],
        defaultThinkingOptionId: "low",
      },
    ],
    "dsh-tui": [
      { id: '["other","model"]', label: "Other" },
      { id: '["magpie","dsh-tui-default"]', label: "TUI" },
    ],
  };
  const { paseo, patches } = fakePaseo({ models });
  const base = fakeDeps({
    files: {
      [CLAUDE_FILE]: '{"model":"harness-model"}',
      [CODEX_FILE]: 'model = "codex-default"\n',
      "/home/u/.dsh/profiles/paseo/cordis.patch.yml": paseoProfile,
      "/home/u/.dsh/profiles/acp/cordis.patch.yml": acpProfile,
    },
    stdout: { debug: '{"model":"magpie/glm"}' },
  });
  const outcomes = await syncHarnessDefaults({ ...base, paseo, log: () => {}, shown: memoryShownStore() });
  const byProvider = new Map(outcomes.map((outcome) => [outcome.provider, outcome]));
  assert.deepEqual(
    [byProvider.get("dsh-pi")?.outcome, byProvider.get("dsh-pi")?.model],
    ["pinned", "magpie/dsh-pi-default"],
  );
  assert.deepEqual(
    [byProvider.get("dsh-tui")?.outcome, byProvider.get("dsh-tui")?.model],
    ["pinned", '["magpie","dsh-tui-default"]'],
  );
  const dshPiPatch = patches.find((patch) => "dsh-pi" in (patch.providers ?? {}))?.providers?.["dsh-pi"];
  assert.deepEqual(dshPiPatch?.additionalModels, [
    {
      id: "magpie/dsh-pi-default",
      label: "PI",
      description: "Harness default · /home/u/.dsh/profiles/paseo/cordis.patch.yml",
      isDefault: true,
      thinkingOptions: [{ id: "max", label: "Max", isDefault: true }],
    },
  ]);
  assert.deepEqual(dshPiPatch?.shownModels, ["magpie/dsh-pi-default", "other/model"]);
  const dshTuiPatch = patches.find((patch) => "dsh-tui" in (patch.providers ?? {}))?.providers?.["dsh-tui"];
  assert.deepEqual(dshTuiPatch?.shownModels, ['["magpie","dsh-tui-default"]', '["other","model"]']);
  assert.equal(dshTuiPatch?.additionalModels?.[0]?.id, '["magpie","dsh-tui-default"]');
  assert.equal(dshTuiPatch?.additionalModels?.[0]?.isDefault, true);
});

test("revertManagedEntries restores Paseo's defaults only when the plugin is disabled", async () => {
  const enabled = fakePaseo({
    providers: { claude: { additionalModels: [FOREIGN, MANAGED] } },
    plugins: { [PLUGIN_ID]: { enabled: true } },
  });
  assert.deepEqual(await revertManagedEntries(enabled.paseo), []);
  assert.deepEqual(enabled.patches, []);

  const disabled = fakePaseo({
    providers: { claude: { additionalModels: [FOREIGN, MANAGED] }, codex: { additionalModels: [MANAGED] } },
    plugins: { [PLUGIN_ID]: { enabled: false } },
  });
  assert.deepEqual(await revertManagedEntries(disabled.paseo), ["claude", "codex"]);
  assert.deepEqual(disabled.patches, [
    { providers: { claude: { additionalModels: [FOREIGN] }, codex: { additionalModels: [] } } },
  ]);

  const removed = fakePaseo({ providers: { claude: { additionalModels: [MANAGED] } } });
  assert.deepEqual(await revertManagedEntries(removed.paseo), ["claude"]);
});

test("revertManagedEntries puts back the model order only when it is still the plugin's", async () => {
  const shown = memoryShownStore({
    claude: { original: null, written: ["lead", "other"] },
    codex: { original: ["other", "lead"], written: ["lead", "other"] },
    opencode: { original: null, written: ["lead", "other"] },
  });
  const { paseo, patches } = fakePaseo({
    providers: {
      claude: { shownModels: ["lead", "other"] },
      // Changed by hand since, so it stays.
      codex: { shownModels: ["other", "lead"] },
      opencode: { shownModels: ["lead", "other"] },
    },
    plugins: { [PLUGIN_ID]: { enabled: false } },
  });
  assert.deepEqual(await revertManagedEntries(paseo, shown), ["claude", "opencode"]);
  // Codex was changed by hand since, so its order stays.
  assert.deepEqual(patches, [
    { providers: { claude: { shownModels: [] }, opencode: { shownModels: [] } } },
  ]);
  assert.deepEqual(await shown.load(), {});
});

test("fingerprint follows content and reports a missing file", async () => {
  const paths = ["/a", "/b"];
  const one = fakeDeps({ files: { "/a": "one", "/b": "two" } });
  const same = fakeDeps({ files: { "/a": "one", "/b": "two" } });
  const changed = fakeDeps({ files: { "/a": "one!", "/b": "two" } });
  const missing = fakeDeps({ files: { "/a": "one" } });
  assert.equal(await fingerprint(one, paths), await fingerprint(same, paths));
  assert.notEqual(await fingerprint(one, paths), await fingerprint(changed, paths));
  assert.match(await fingerprint(missing, paths), /\nmissing$/);
});

test("watchedPaths covers every file the defaults are read from", () => {
  const paths = watchedPaths({ HOME: "/home/u" });
  assert.deepEqual(paths.slice(0, 5), [
    "/home/u/.claude/settings.json",
    "/home/u/.codex/config.toml",
    "/home/u/.config/opencode/opencode.jsonc",
    "/home/u/.config/opencode/opencode.json",
    "/home/u/.config/opencode/config.json",
  ]);
  for (const path of [
    "/home/u/.paseo/opencode-home/opencode.json",
    "/home/u/.paseo/opencode-home/.opencode/opencode.jsonc",
    "/home/u/.paseo/opencode.jsonc",
    "/home/u/.opencode/opencode.json",
    "/opencode.json",
    "/home/u/.dsh/profiles/paseo/cordis.patch.yml",
    "/home/u/.dsh/profiles/acp/cordis.patch.yml",
    "/home/u/.dsh/cordis.patch.yml",
  ]) {
    assert.ok(paths.includes(path), path);
  }
  assert.equal(paths.at(-1), "/home/u/.dsh/cordis.patch.yml");
});
const MINIMAX: CatalogModel = {
  id: "volcengine-plan/minimax-m4[1m]",
  label: "volcengine-plan/minimax-m4[1m]",
  thinkingOptions: [
    { id: "low", label: "Low", isDefault: false },
    { id: "medium", label: "Medium", isDefault: false },
    { id: "high", label: "High", isDefault: true },
    { id: "max", label: "Max", isDefault: false },
  ],
  defaultThinkingOptionId: "high",
};
const XHIGH: Resolution = {
  kind: "model",
  id: MINIMAX.id,
  source: "s",
  thinking: { id: "xhigh", label: "Extra High", capability: "xhigh_effort", declared: ["effort", "xhigh_effort"] },
};

test("planThinking adds a declared level the provider does not offer", () => {
  assert.deepEqual(planThinking(MINIMAX, XHIGH.thinking), {
    thinkingOptions: [
      { id: "low", label: "Low", isDefault: false },
      { id: "medium", label: "Medium", isDefault: false },
      { id: "high", label: "High", isDefault: false },
      { id: "max", label: "Max", isDefault: false },
      { id: "xhigh", label: "Extra High", isDefault: true },
    ],
  });
});

test("planThinking marks an offered level as the default and keeps every option", () => {
  const plan = planThinking(MINIMAX, { id: "max", label: "Max" });
  assert.equal(plan?.thinkingOptions.length, 4);
  assert.equal(plan?.thinkingOptions.find((option) => option.id === "max")?.isDefault, true);
  assert.equal(plan?.thinkingOptions.find((option) => option.id === "high")?.isDefault, false);
});

test("planThinking leaves the provider alone when the model does not declare the level", () => {
  assert.equal(planThinking(MINIMAX, { id: "xhigh", label: "Extra High", capability: "xhigh_effort" }), null);
  assert.equal(
    planThinking(MINIMAX, { id: "xhigh", label: "Extra High", capability: "xhigh_effort", declared: ["effort"] }),
    null,
  );
  assert.equal(planThinking(MINIMAX, undefined), null);
});

test("planThinking writes nothing when the provider already defaults to the level", () => {
  assert.equal(planThinking(MINIMAX, { id: "high", label: "High" }), null);
});

test("planProviderUpdate pins the model with its effort", () => {
  const plan = planProviderUpdate({ provider: "claude", models: [CLAUDE_MODELS[0], MINIMAX], resolution: XHIGH });
  const entry = plan.entries?.[0];
  assert.equal(plan.entries?.length, 1);
  assert.equal(entry?.isDefault, true);
  assert.equal(entry?.defaultThinkingOptionId, undefined);
  assert.equal(entry?.thinkingOptions?.at(-1)?.id, "xhigh");
  assert.equal(plan.outcome.detail, "s; effort xhigh");
});

test("planProviderUpdate says when the effort is left alone", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: [CLAUDE_MODELS[0], MINIMAX],
    resolution: { kind: "model", id: MINIMAX.id, source: "s", thinking: { id: "xhigh", label: "Extra High", capability: "xhigh_effort" } },
  });
  assert.equal(plan.entries?.[0]?.thinkingOptions, undefined);
  assert.equal(plan.outcome.detail, "s; effort xhigh not offered, thinking left alone");
});

test("planProviderUpdate pins a model that is already the default when its effort differs", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: [{ ...MINIMAX, isDefault: true }],
    resolution: { kind: "model", id: MINIMAX.id, source: "s", thinking: { id: "max", label: "Max" } },
  });
  assert.equal(plan.outcome.outcome, "pinned");
  assert.equal(plan.entries?.[0]?.thinkingOptions?.find((option) => option.id === "max")?.isDefault, true);
});

test("planProviderUpdate keeps the effort options a previous sync wrote", () => {
  const first = planProviderUpdate({ provider: "claude", models: [CLAUDE_MODELS[0], MINIMAX], resolution: XHIGH });
  // What Paseo lists once the entry is in the config: the options the entry carries.
  const listed: CatalogModel = {
    ...MINIMAX,
    thinkingOptions: first.entries?.[0]?.thinkingOptions,
    defaultThinkingOptionId: "xhigh",
  };
  const second = planProviderUpdate({
    provider: "claude",
    models: [CLAUDE_MODELS[0], listed],
    current: first.entries ?? [],
    resolution: XHIGH,
  });
  assert.equal(second.entries, null);
  assert.equal(second.outcome.outcome, "already");
});

test("persistedEntry keeps only the fields the config keeps", () => {
  assert.deepEqual(
    persistedEntry({
      id: "a",
      label: "A",
      description: "d",
      isDefault: true,
      defaultThinkingOptionId: "high",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true, metadata: { x: 1 } }],
      extra: 1,
    }),
    {
      id: "a",
      label: "A",
      description: "d",
      isDefault: true,
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
    },
  );
});

test("syncHarnessDefaults treats a provider that is not installed as absent, not as an error", async () => {
  const { paseo, patches } = fakePaseo({
    models: { ...SYNC_MODELS, opencode: new Error("Provider opencode is not configured") },
  });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  const opencode = outcomes.find((outcome) => outcome.provider === "opencode");
  assert.equal(opencode?.outcome, "absent");
  assert.equal(opencode?.detail, "Provider opencode is not configured");
  assert.equal(patches.length, 2);
});

test("syncHarnessDefaults treats a disabled provider as absent", async () => {
  const { paseo } = fakePaseo({
    models: { ...SYNC_MODELS, opencode: new Error("Provider opencode is disabled") },
  });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  assert.equal(outcomes.find((outcome) => outcome.provider === "opencode")?.outcome, "absent");
});

test("syncHarnessDefaults treats a provider whose plugin is not installed as absent", async () => {
  const { paseo } = fakePaseo({
    models: { ...SYNC_MODELS, opencode: new Error("Unknown provider: opencode") },
  });
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  const opencode = outcomes.find((outcome) => outcome.provider === "opencode");
  assert.equal(opencode?.outcome, "absent");
  assert.equal(opencode?.detail, "Unknown provider: opencode");
});

test("planProviderUpdate drops its entry when the harness names a model the provider no longer lists", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    current: [FOREIGN, MANAGED],
    resolution: { kind: "model", id: "gone", source: "s" },
  });
  assert.deepEqual(plan.entries, [FOREIGN]);
  assert.equal(plan.outcome.outcome, "cleared");
  assert.equal(plan.outcome.model, "gone");
  const nothingPinned = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    resolution: { kind: "model", id: "gone", source: "s" },
  });
  assert.equal(nothingPinned.entries, null);
  assert.equal(nothingPinned.outcome.outcome, "skipped");
});

test("syncHarnessDefaults patches a fast provider while a slow one is still reading its default", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = fakeDeps({ stdout: { debug: '{"model":"magpie/glm"}' } });
  const pending = syncHarnessDefaults(
    syncDeps(paseo, {
      exec: async (command, args, options) => {
        if (args[0] === "debug") {
          await gate;
        }
        return slow.exec(command, args, options);
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    patches.flatMap((patch) => Object.keys(patch.providers ?? {})).sort(),
    ["claude", "codex"],
  );
  assert.deepEqual(patches.find((patch) => "claude" in (patch.providers ?? {}))?.providers?.claude, {
    additionalModels: [managedFor("harness-model", "Harness", CLAUDE_FILE)],
    shownModels: ["harness-model", "claude-opus-5-5"],
  });
  release();
  const outcomes = await pending;
  assert.equal(outcomes.find((outcome) => outcome.provider === "opencode")?.outcome, "pinned");
});
test("syncHarnessDefaults reports a provider it could not save and keeps the others", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  const original = paseo.config.patch.bind(paseo.config);
  paseo.config.patch = (async (patch: Parameters<typeof original>[0]) => {
    if (patch.providers && "opencode" in patch.providers) {
      throw new Error("store busy");
    }
    return original(patch);
  }) as typeof paseo.config.patch;
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  assert.equal(outcomes.find((outcome) => outcome.provider === "opencode")?.outcome, "error");
  assert.match(outcomes.find((outcome) => outcome.provider === "opencode")?.detail ?? "", /could not save: store busy/);
  assert.equal(outcomes.find((outcome) => outcome.provider === "claude")?.outcome, "pinned");
  assert.equal(patches.length, 2);
});

test("planProviderUpdate adds the resolution note to the detail", () => {
  const plan = planProviderUpdate({
    provider: "claude",
    models: CLAUDE_MODELS,
    resolution: { kind: "model", id: "harness-model", source: "s", note: "effort sources disagree (low, high), thinking left alone" },
  });
  assert.equal(plan.outcome.detail, "s; effort sources disagree (low, high), thinking left alone");
  assert.equal(plan.entries?.[0]?.thinkingOptions, undefined);
});

test("syncHarnessDefaults keeps an entry added to the config while the sync was running", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  let claudeListed = false;
  const listModels = paseo.providers.listModels.bind(paseo.providers);
  paseo.providers.listModels = (async (provider: string) => {
    if (provider === "claude") {
      claudeListed = true;
    }
    return listModels(provider);
  }) as typeof paseo.providers.listModels;
  const get = paseo.config.get.bind(paseo.config);
  paseo.config.get = (async () => {
    const result = await get();
    if (claudeListed) {
      result.config.providers = { claude: { additionalModels: [FOREIGN] } };
    }
    return result;
  }) as typeof paseo.config.get;
  await syncHarnessDefaults(syncDeps(paseo));
  const claudePatch = patches.find((patch) => "claude" in (patch.providers ?? {}));
  assert.deepEqual(claudePatch?.providers?.claude?.additionalModels, [
    FOREIGN,
    managedFor("harness-model", "Harness", CLAUDE_FILE),
  ]);
});

test("syncHarnessDefaults reports a config it cannot read", async () => {
  const { paseo, patches } = fakePaseo({ models: SYNC_MODELS });
  paseo.config.get = (async () => {
    throw new Error("store closed");
  }) as typeof paseo.config.get;
  const outcomes = await syncHarnessDefaults(syncDeps(paseo));
  assert.ok(outcomes.every((outcome) => outcome.outcome === "error"));
  assert.match(outcomes[0]?.detail ?? "", /could not read the config: store closed/);
  assert.deepEqual(patches, []);
});

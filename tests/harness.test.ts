import assert from "node:assert/strict";
import test from "node:test";
import {
  claudeModelCapabilities,
  claudeSettingsPath,
  codexConfigPath,
  dshHome,
  dshModelId,
  dshProfilePatchPath,
  dshWatchedPaths,
  opencodeConfigPaths,
  opencodeProjectPaths,
  opencodeServerDir,
  parseClaudeModelCapabilities,
  parseClaudeSettings,
  parseCodexDefaults,
  parseDshDefaultModel,
  parseOpencodeModel,
  resolveClaude,
  resolveClaudeDefault,
  resolveClaudeEffort,
  resolveCodex,
  resolveDshPi,
  resolveDshTui,
  resolveOpencode,
} from "../server/harness.ts";
import { fakeDeps } from "./fake.ts";

// ── Claude ───────────────────────────────────────────────────────────────────

test("parseClaudeSettings keeps the model and the string env values", () => {
  assert.deepEqual(parseClaudeSettings('{"model":" m ","env":{"ANTHROPIC_MODEL":"e","N":1,"B":true}}'), {
    model: "m",
    env: { ANTHROPIC_MODEL: "e" },
  });
});

test("parseClaudeSettings tolerates a settings file that is not an object", () => {
  assert.deepEqual(parseClaudeSettings("[]"), { env: {} });
  assert.deepEqual(parseClaudeSettings('{"env":"nope"}'), { env: {} });
});

test("resolveClaudeDefault prefers settings env, then the process env, then model", () => {
  const settings = { model: "from-model", env: { ANTHROPIC_MODEL: "from-settings-env" } };
  assert.deepEqual(resolveClaudeDefault(settings, { ANTHROPIC_MODEL: "from-process-env" }), {
    kind: "model",
    id: "from-settings-env",
    source: "env.ANTHROPIC_MODEL",
  });
  assert.deepEqual(resolveClaudeDefault(settings, {}), {
    kind: "model",
    id: "from-settings-env",
    source: "env.ANTHROPIC_MODEL",
  });
  assert.deepEqual(resolveClaudeDefault({ model: "from-model", env: {} }, { ANTHROPIC_MODEL: "from-process-env" }), {
    kind: "model",
    id: "from-process-env",
    source: "ANTHROPIC_MODEL",
  });
  assert.deepEqual(resolveClaudeDefault({ model: "from-model", env: {} }, {}), {
    kind: "model",
    id: "from-model",
    source: "model",
  });
});

test("resolveClaudeDefault skips a layer that says default", () => {
  assert.deepEqual(resolveClaudeDefault({ model: "from-model", env: { ANTHROPIC_MODEL: "default" } }, {}), {
    kind: "model",
    id: "from-model",
    source: "model",
  });
  assert.deepEqual(resolveClaudeDefault({ model: "default", env: {} }, {}), { kind: "none", reason: "names no model" });
});

test("resolveClaudeDefault resolves a family alias through its env mapping", () => {
  assert.deepEqual(resolveClaudeDefault({ model: "opus", env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "gw/opus-x" } }, {}), {
    kind: "model",
    id: "gw/opus-x",
    source: "model (opus → ANTHROPIC_DEFAULT_OPUS_MODEL)",
  });
  assert.deepEqual(resolveClaudeDefault({ model: "Sonnet[1m]", env: {} }, { ANTHROPIC_DEFAULT_SONNET_MODEL: "gw/sonnet" }), {
    kind: "model",
    id: "gw/sonnet",
    source: "model (Sonnet[1m] → ANTHROPIC_DEFAULT_SONNET_MODEL)",
  });
});

test("resolveClaudeDefault reports an alias with no mapping instead of guessing", () => {
  assert.deepEqual(resolveClaudeDefault({ model: "haiku", env: {} }, {}), {
    kind: "none",
    reason: 'model names the alias "haiku" and ANTHROPIC_DEFAULT_HAIKU_MODEL is unset',
  });
});

test("claudeSettingsPath honours CLAUDE_CONFIG_DIR", () => {
  assert.equal(claudeSettingsPath({ HOME: "/home/u" }), "/home/u/.claude/settings.json");
  assert.equal(claudeSettingsPath({ HOME: "/home/u", CLAUDE_CONFIG_DIR: "/cfg" }), "/cfg/settings.json");
});

test("resolveClaude reads the settings file and names it as the source", async () => {
  const deps = fakeDeps({ files: { "/home/u/.claude/settings.json": '{"model":"gw/model"}' } });
  assert.deepEqual(await resolveClaude(deps), {
    kind: "model",
    id: "gw/model",
    source: "/home/u/.claude/settings.json",
  });
});

test("resolveClaude treats a missing file as no model and a broken one as an error", async () => {
  assert.deepEqual(await resolveClaude(fakeDeps()), { kind: "none", reason: "names no model" });
  const broken = fakeDeps({ files: { "/home/u/.claude/settings.json": "{ not json" } });
  const resolved = await resolveClaude(broken);
  assert.equal(resolved.kind, "error");
});

test("parseClaudeSettings keeps effortLevel", () => {
  assert.deepEqual(parseClaudeSettings('{"effortLevel":" xhigh ","model":"m"}'), {
    model: "m",
    env: {},
    effortLevel: "xhigh",
  });
});

test("resolveClaudeEffort follows the sources when they agree", () => {
  assert.deepEqual(resolveClaudeEffort({ env: { CLAUDE_CODE_EFFORT_LEVEL: "xhigh" }, effortLevel: "xhigh" }, {}), {
    kind: "effort",
    id: "xhigh",
    label: "Extra High",
    capability: "xhigh_effort",
  });
  assert.deepEqual(resolveClaudeEffort({ env: {}, effortLevel: "HIGH" }, {}), { kind: "effort", id: "high", label: "High" });
  assert.deepEqual(resolveClaudeEffort({ env: {} }, { CLAUDE_CODE_EFFORT_LEVEL: "max" }), {
    kind: "effort",
    id: "max",
    label: "Max",
    capability: "max_effort",
  });
});

test("resolveClaudeEffort reports an unclear effort with its reason", () => {
  assert.deepEqual(resolveClaudeEffort({ env: {}, effortLevel: "low" }, { CLAUDE_CODE_EFFORT_LEVEL: "high" }), {
    kind: "unclear",
    detail: "effort sources disagree (high, low), thinking left alone",
  });
  assert.equal(resolveClaudeEffort({ env: { CLAUDE_CODE_EFFORT_LEVEL: "max" }, effortLevel: "xhigh" }, {}).kind, "unclear");
  assert.equal(resolveClaudeEffort({ env: {}, effortLevel: "auto" }, {}).kind, "unclear");
  assert.deepEqual(resolveClaudeEffort({ env: {} }, {}), { kind: "unset" });
});

test("parseClaudeModelCapabilities reads the id=token list", () => {
  const capabilities = parseClaudeModelCapabilities("a=effort,xhigh_effort; b = effort ;broken;=x");
  assert.deepEqual([...capabilities.entries()], [
    ["a", ["effort", "xhigh_effort"]],
    ["b", ["effort"]],
  ]);
  assert.equal(parseClaudeModelCapabilities(undefined).size, 0);
});

test("claudeModelCapabilities finds a model with and without the 1m suffix", () => {
  const settings = { env: { CLAUDE_CODE_MODEL_CAPABILITIES: "gw/m=effort,xhigh_effort;other=effort" } };
  assert.deepEqual(claudeModelCapabilities(settings, {}, "gw/m[1m]"), ["effort", "xhigh_effort"]);
  assert.deepEqual(claudeModelCapabilities(settings, {}, "gw/m"), ["effort", "xhigh_effort"]);
  assert.equal(claudeModelCapabilities(settings, {}, "missing"), undefined);
  assert.deepEqual(
    claudeModelCapabilities({ env: {} }, { CLAUDE_CODE_MODEL_CAPABILITIES: "gw/m=effort" }, "gw/m"),
    ["effort"],
  );
});

test("resolveClaude reports the effort and what the model declares", async () => {
  const settings =
    '{"model":"gw/m[1m]","effortLevel":"xhigh","env":{"CLAUDE_CODE_MODEL_CAPABILITIES":"gw/m=effort,xhigh_effort"}}';
  const deps = fakeDeps({ files: { "/home/u/.claude/settings.json": settings } });
  assert.deepEqual(await resolveClaude(deps), {
    kind: "model",
    id: "gw/m[1m]",
    source: "/home/u/.claude/settings.json",
    thinking: { id: "xhigh", label: "Extra High", capability: "xhigh_effort", declared: ["effort", "xhigh_effort"] },
  });
});

test("resolveClaude says so when the effort sources disagree", async () => {
  const deps = fakeDeps({
    env: { HOME: "/home/u", CLAUDE_CODE_EFFORT_LEVEL: "low" },
    files: { "/home/u/.claude/settings.json": '{"model":"gw/m","effortLevel":"xhigh"}' },
  });
  assert.deepEqual(await resolveClaude(deps), {
    kind: "model",
    id: "gw/m",
    source: "/home/u/.claude/settings.json",
    note: "effort sources disagree (low, xhigh), thinking left alone",
  });
});

// ── Codex ────────────────────────────────────────────────────────────────────

test("parseCodexDefaults reads the top-level keys before the first table", () => {
  const toml = [
    "# comment with model = \"ignored\"",
    'model = "a/b"   # trailing comment',
    'model_reasoning_effort = "max"',
    "",
    "[model_providers.magpie]",
    'model = "nested"',
  ].join("\n");
  assert.deepEqual(parseCodexDefaults(toml), { model: "a/b" });
});

test("parseCodexDefaults keeps a hash inside a quoted value", () => {
  assert.deepEqual(parseCodexDefaults('model = "a#b"\n'), { model: "a#b" });
  assert.deepEqual(parseCodexDefaults("model = 'single'\n"), { model: "single" });
});

test("parseCodexDefaults reads a selected profile", () => {
  assert.deepEqual(parseCodexDefaults('profile = "work"\nmodel = "m"\n'), { profile: "work", model: "m" });
});

test("resolveCodex returns the configured model", async () => {
  const deps = fakeDeps({ files: { "/home/u/.codex/config.toml": 'model = "gw/ds"\n' } });
  assert.deepEqual(await resolveCodex(deps), { kind: "model", id: "gw/ds", source: "/home/u/.codex/config.toml" });
});

test("resolveCodex leaves a profile, a default and a missing file to Codex", async () => {
  const profile = fakeDeps({ files: { "/home/u/.codex/config.toml": 'profile = "work"\nmodel = "m"\n' } });
  assert.equal((await resolveCodex(profile)).kind, "none");
  const fallback = fakeDeps({ files: { "/home/u/.codex/config.toml": 'model = "default"\n' } });
  assert.equal((await resolveCodex(fallback)).kind, "none");
  assert.equal((await resolveCodex(fakeDeps())).kind, "none");
});

test("codexConfigPath honours CODEX_HOME", () => {
  assert.equal(codexConfigPath({ HOME: "/home/u" }), "/home/u/.codex/config.toml");
  assert.equal(codexConfigPath({ HOME: "/home/u", CODEX_HOME: "/cx" }), "/cx/config.toml");
});

// ── OpenCode ─────────────────────────────────────────────────────────────────

test("parseOpencodeModel reads model and rejects anything else", () => {
  assert.equal(parseOpencodeModel('{"model":"magpie/x","small_model":"y"}'), "magpie/x");
  assert.equal(parseOpencodeModel('{"model":"  "}'), undefined);
  assert.equal(parseOpencodeModel("[]"), undefined);
});

test("opencodeConfigPaths lists the global files OpenCode reads", () => {
  assert.deepEqual(opencodeConfigPaths({ HOME: "/home/u" }), [
    "/home/u/.config/opencode/opencode.jsonc",
    "/home/u/.config/opencode/opencode.json",
    "/home/u/.config/opencode/config.json",
  ]);
  assert.deepEqual(opencodeConfigPaths({ HOME: "/home/u", XDG_CONFIG_HOME: "/x" }), [
    "/x/opencode/opencode.jsonc",
    "/x/opencode/opencode.json",
    "/x/opencode/config.json",
  ]);
  assert.deepEqual(opencodeConfigPaths({ HOME: "/home/u", OPENCODE_CONFIG_DIR: "/d" }), [
    "/d/opencode.jsonc",
    "/d/opencode.json",
    "/d/config.json",
  ]);
  assert.deepEqual(opencodeConfigPaths({ HOME: "/home/u", OPENCODE_CONFIG: "/e.json" }), ["/e.json"]);
});

test("opencodeServerDir is where Paseo starts opencode serve", () => {
  assert.equal(opencodeServerDir({ HOME: "/home/u" }), "/home/u/.paseo/opencode-home");
  assert.equal(opencodeServerDir({ HOME: "/home/u", PASEO_HOME: "~/.other" }), "/home/u/.other/opencode-home");
  assert.equal(opencodeServerDir({ HOME: "/home/u", PASEO_HOME: "~" }), "/home/u/opencode-home");
  assert.equal(opencodeServerDir({ HOME: "/home/u", PASEO_HOME: "/abs/paseo" }), "/abs/paseo/opencode-home");
});

test("opencodeProjectPaths covers the server directory and every ancestor", () => {
  const paths = opencodeProjectPaths("/a/b");
  assert.deepEqual([...paths].sort(), [
    "/.opencode/opencode.json",
    "/.opencode/opencode.jsonc",
    "/a/.opencode/opencode.json",
    "/a/.opencode/opencode.jsonc",
    "/a/b/.opencode/opencode.json",
    "/a/b/.opencode/opencode.jsonc",
    "/a/b/opencode.json",
    "/a/b/opencode.jsonc",
    "/a/opencode.json",
    "/a/opencode.jsonc",
    "/opencode.json",
    "/opencode.jsonc",
  ]);
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(opencodeProjectPaths("/"), [
    "/opencode.jsonc",
    "/.opencode/opencode.jsonc",
    "/opencode.json",
    "/.opencode/opencode.json",
  ]);
});

test("resolveOpencode asks OpenCode in the server directory, with the daemon's environment", async () => {
  const env = { HOME: "/home/u", PASEO_HOME: "/paseo", OPENCODE_CONFIG_CONTENT: '{"model":"magpie/content"}' };
  const deps = fakeDeps({ env, dirs: ["/paseo/opencode-home"], stdout: { debug: '{"model":"magpie/glm"}' } });
  assert.deepEqual(await resolveOpencode(deps), { kind: "model", id: "magpie/glm", source: "opencode debug config" });
  assert.deepEqual(deps.calls[0]?.args, ["debug", "config"]);
  assert.equal(deps.calls[0]?.options?.cwd, "/paseo/opencode-home");
  assert.deepEqual(deps.calls[0]?.options?.env, env);
});

test("resolveOpencode starts from the nearest existing directory", async () => {
  const deps = fakeDeps({ env: { HOME: "/home/u" }, dirs: ["/home/u"], stdout: { debug: '{"model":"magpie/glm"}' } });
  await resolveOpencode(deps);
  assert.equal(deps.calls[0]?.options?.cwd, "/home/u");
});

test("resolveOpencode reports a failure instead of throwing", async () => {
  const deps = fakeDeps({ execError: new Error("spawn ENOENT") });
  assert.deepEqual(await resolveOpencode(deps), { kind: "error", message: "opencode debug config: spawn ENOENT" });
});

// ── DeepSeek Harness ─────────────────────────────────────────────────────────

test("parseDshDefaultModel reads the agent-default-model row and ignores indented rows", () => {
  const yaml = [
    "- id: llm",
    "  config:",
    "    provider: nested-provider",
    "    model: nested-model",
    "- id: preset-standard",
    "  config:",
    "    plugins:",
    "      - id: agent-default-model",
    "        config:",
    "          provider: nested",
    "          model: nested",
    "- id: agent-default-model # default",
    "  config:",
    '    provider: "magpie"',
    "    model: volcengine-plan/deepseek-v4-1-flash-1214 # current",
    '    reasoningEffort: "max"',
    "- id: compaction-basic",
    "  config:",
    "    thresholdRatio: 0.6",
  ].join("\n");
  assert.deepEqual(parseDshDefaultModel(yaml), {
    provider: "magpie",
    model: "volcengine-plan/deepseek-v4-1-flash-1214",
    reasoningEffort: "max",
  });
});

test("parseDshDefaultModel lets a later row win and returns nothing when no row names a model", () => {
  const yaml = [
    "- id: agent-default-model",
    "  config:",
    "    provider: first",
    "    model: one",
    "- id: agent-default-model",
    "  config:",
    "    provider: 'second'",
    "    model: 'two'",
  ].join("\n");
  assert.deepEqual(parseDshDefaultModel(yaml), { provider: "second", model: "two" });
  assert.equal(parseDshDefaultModel("- id: other\n  config:\n    provider: a\n    model: b\n"), undefined);
  assert.equal(parseDshDefaultModel(""), undefined);
});

test("dshModelId formats the id each Paseo DSH provider lists", () => {
  assert.equal(
    dshModelId("pi", "magpie", "volcengine-plan/deepseek-v4-1-flash-1214"),
    "magpie/volcengine-plan/deepseek-v4-1-flash-1214",
  );
  assert.equal(
    dshModelId("tui", "magpie", "volcengine-plan/deepseek-v4-1-flash-1214"),
    '["magpie","volcengine-plan/deepseek-v4-1-flash-1214"]',
  );
});

test("dsh resolver reads the profile patch and converts the route to Paseo's model id", async () => {
  const patch = [
    "- id: agent-default-model",
    "  config:",
    "    provider: magpie",
    "    model: volcengine-plan/deepseek-v4-1-flash-1214",
    '    reasoningEffort: "max"',
  ].join("\n");
  const deps = fakeDeps({
    files: {
      "/home/u/.dsh/profiles/paseo/cordis.patch.yml": patch,
      "/home/u/.dsh/profiles/acp/cordis.patch.yml": patch,
    },
  });
  assert.deepEqual(await resolveDshPi(deps), {
    kind: "model",
    id: "magpie/volcengine-plan/deepseek-v4-1-flash-1214",
    source: "/home/u/.dsh/profiles/paseo/cordis.patch.yml",
    thinking: { id: "max", label: "Max" },
  });
  assert.deepEqual(await resolveDshTui(deps), {
    kind: "model",
    id: '["magpie","volcengine-plan/deepseek-v4-1-flash-1214"]',
    source: "/home/u/.dsh/profiles/acp/cordis.patch.yml",
    thinking: { id: "max", label: "Max" },
  });
});

test("dsh resolver lets the home-level patch outrank the profile patch", async () => {
  const deps = fakeDeps({
    files: {
      "/home/u/.dsh/profiles/paseo/cordis.patch.yml":
        "- id: agent-default-model\n  config:\n    provider: old\n    model: old\n",
      "/home/u/.dsh/cordis.patch.yml":
        '- id: agent-default-model\n  config:\n    provider: "home"\n    model: "new"\n',
    },
  });
  assert.deepEqual(await resolveDshPi(deps), {
    kind: "model",
    id: "home/new",
    source: "/home/u/.dsh/cordis.patch.yml",
  });
});

test("dsh resolver reports a missing default as none, honours DSH_HOME and reports read errors", async () => {
  assert.equal((await resolveDshPi(fakeDeps())).kind, "none");
  const custom = fakeDeps({
    env: { HOME: "/home/u", DSH_HOME: "/srv/dsh", PASEO_DSH_PROFILE: "work" },
    files: {
      "/srv/dsh/profiles/work/cordis.patch.yml":
        "- id: agent-default-model\n  config:\n    provider: p\n    model: m\n",
    },
  });
  assert.equal(custom.env.DSH_HOME === "/srv/dsh" && dshHome(custom.env) === "/srv/dsh", true);
  assert.equal(
    dshProfilePatchPath(custom.env, "work"),
    "/srv/dsh/profiles/work/cordis.patch.yml",
  );
  assert.deepEqual(await resolveDshPi(custom), { kind: "model", id: "p/m", source: "/srv/dsh/profiles/work/cordis.patch.yml" });
  const broken = fakeDeps({
    files: { "/home/u/.dsh/profiles/paseo/cordis.patch.yml": "ok" },
  });
  broken.readFile = async (path: string) => {
    if (path.endsWith("cordis.patch.yml")) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }
    return "";
  };
  const result = await resolveDshPi(broken);
  assert.equal(result.kind, "error");
});

test("dshWatchedPaths covers the paseo and acp profile patches and the home patch", () => {
  assert.deepEqual(dshWatchedPaths({ HOME: "/home/u" }), [
    "/home/u/.dsh/profiles/paseo/cordis.patch.yml",
    "/home/u/.dsh/profiles/acp/cordis.patch.yml",
    "/home/u/.dsh/cordis.patch.yml",
  ]);
  assert.deepEqual(dshWatchedPaths({ HOME: "/home/u", DSH_HOME: "/d", PASEO_DSH_PROFILE: "work" }), [
    "/d/profiles/work/cordis.patch.yml",
    "/d/profiles/acp/cordis.patch.yml",
    "/d/cordis.patch.yml",
  ]);
});

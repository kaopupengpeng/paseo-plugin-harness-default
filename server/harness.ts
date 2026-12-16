/**
 * Reads the default model each harness names in its own configuration.
 *
 * The parsers are pure so they can be unit tested; the resolvers take their file and process
 * access as dependencies for the same reason.
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** The thinking level a harness starts with, when it names one and Paseo can offer it. */
export interface ThinkingDefault {
  id: string;
  label: string;
  /** The capability token a model must declare for this level, when it needs one. */
  capability?: string;
  /** Capability tokens the model declares, or undefined when it declares none. */
  declared?: string[];
}

export type Resolution =
  | { kind: "model"; id: string; source: string; thinking?: ThinkingDefault; note?: string }
  | { kind: "none"; reason: string }
  | { kind: "error"; message: string };

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
}

export interface HarnessDeps {
  env: NodeJS.ProcessEnv;
  readFile(path: string): Promise<string>;
  exists(path: string): Promise<boolean>;
  exec(command: string, args: string[], options?: ExecOptions): Promise<{ stdout: string }>;
}

const COMMAND_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

// ── Claude ───────────────────────────────────────────────────────────────────

export function claudeSettingsPath(env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir(env), ".claude"), "settings.json");
}

export interface ClaudeSettings {
  model?: string;
  env: Record<string, string>;
  effortLevel?: string;
}

export function parseClaudeSettings(text: string): ClaudeSettings {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    return { env: {} };
  }
  const env: Record<string, string> = {};
  if (isRecord(parsed.env)) {
    for (const [key, value] of Object.entries(parsed.env)) {
      const text = optionalString(value);
      if (text) {
        env[key] = text;
      }
    }
  }
  const model = optionalString(parsed.model);
  const effortLevel = optionalString(parsed.effortLevel);
  return { ...(model ? { model } : {}), env, ...(effortLevel ? { effortLevel } : {}) };
}

const CLAUDE_EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};
/** Levels that need a capability token of their own; the others only need `effort`. */
const CLAUDE_EFFORT_CAPABILITY: Record<string, string> = { xhigh: "xhigh_effort", max: "max_effort" };

export type ClaudeEffort =
  | { kind: "effort"; id: string; label: string; capability?: string }
  | { kind: "unset" }
  | { kind: "unclear"; detail: string };

/**
 * The effort Claude Code starts with. A process `CLAUDE_CODE_EFFORT_LEVEL` outranks `effortLevel`,
 * and `settings.json`'s own `env.CLAUDE_CODE_EFFORT_LEVEL` is honoured. Which of the two
 * environment layers wins was not tested, so sources that disagree report no effort.
 */
export function resolveClaudeEffort(settings: ClaudeSettings, processEnv: NodeJS.ProcessEnv): ClaudeEffort {
  const sources = [settings.env.CLAUDE_CODE_EFFORT_LEVEL, processEnv.CLAUDE_CODE_EFFORT_LEVEL, settings.effortLevel]
    .map((value) => value?.trim().toLowerCase())
    .filter((value): value is string => Boolean(value));
  const id = sources[0];
  if (id === undefined) {
    return { kind: "unset" };
  }
  if (!sources.every((value) => value === id)) {
    return { kind: "unclear", detail: `effort sources disagree (${[...new Set(sources)].join(", ")}), thinking left alone` };
  }
  const label = CLAUDE_EFFORT_LABELS[id];
  if (!label) {
    return { kind: "unclear", detail: `effort "${id}" is not a level Paseo offers, thinking left alone` };
  }
  const capability = CLAUDE_EFFORT_CAPABILITY[id];
  return capability ? { kind: "effort", id, label, capability } : { kind: "effort", id, label };
}

/** `CLAUDE_CODE_MODEL_CAPABILITIES`: `id=token,token;id=token`. */
export function parseClaudeModelCapabilities(raw: string | undefined): Map<string, string[]> {
  const capabilities = new Map<string, string[]>();
  for (const entry of raw?.split(";") ?? []) {
    const separator = entry.indexOf("=");
    if (separator < 1) {
      continue;
    }
    const id = entry.slice(0, separator).trim();
    const tokens = entry
      .slice(separator + 1)
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean);
    if (id && tokens.length > 0) {
      capabilities.set(id, tokens);
    }
  }
  return capabilities;
}

/** What the model declares, looked up with and without the `[1m]` context suffix. */
export function claudeModelCapabilities(
  settings: ClaudeSettings,
  processEnv: NodeJS.ProcessEnv,
  modelId: string,
): string[] | undefined {
  const raw = settings.env.CLAUDE_CODE_MODEL_CAPABILITIES ?? processEnv.CLAUDE_CODE_MODEL_CAPABILITIES;
  const capabilities = parseClaudeModelCapabilities(raw);
  return capabilities.get(modelId) ?? capabilities.get(modelId.replace(/\[1m\]$/i, ""));
}

/** The family aliases Claude Code maps through `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`. */
const CLAUDE_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;

/**
 * The model Claude Code starts with, in Claude Code's own order of precedence:
 * `env.ANTHROPIC_MODEL` from settings.json, then the process environment, then `model`.
 * A family alias counts only when the environment maps it to a concrete model.
 */
export function resolveClaudeDefault(settings: ClaudeSettings, processEnv: NodeJS.ProcessEnv): Resolution {
  const layers: Array<{ id: string | undefined; source: string }> = [
    { id: settings.env.ANTHROPIC_MODEL, source: "env.ANTHROPIC_MODEL" },
    { id: processEnv.ANTHROPIC_MODEL, source: "ANTHROPIC_MODEL" },
    { id: settings.model, source: "model" },
  ];
  for (const layer of layers) {
    const id = layer.id?.trim();
    if (!id || id === "default") {
      continue;
    }
    const lowered = id.toLowerCase();
    const alias = CLAUDE_ALIASES.find((family) => lowered === family || lowered === `${family}[1m]`);
    if (!alias) {
      return { kind: "model", id, source: layer.source };
    }
    const key = `ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`;
    const mapped = settings.env[key]?.trim() ?? processEnv[key]?.trim();
    if (mapped && mapped !== "default") {
      return { kind: "model", id: mapped, source: `${layer.source} (${id} → ${key})` };
    }
    return { kind: "none", reason: `${layer.source} names the alias "${id}" and ${key} is unset` };
  }
  return { kind: "none", reason: "names no model" };
}

export async function resolveClaude(deps: HarnessDeps): Promise<Resolution> {
  const path = claudeSettingsPath(deps.env);
  let settings: ClaudeSettings = { env: {} };
  try {
    settings = parseClaudeSettings(await deps.readFile(path));
  } catch (error) {
    if (!isMissing(error)) {
      return { kind: "error", message: `${path}: ${errorMessage(error)}` };
    }
  }
  const resolved = resolveClaudeDefault(settings, deps.env);
  if (resolved.kind !== "model") {
    return resolved;
  }
  const effort = resolveClaudeEffort(settings, deps.env);
  if (effort.kind !== "effort") {
    return {
      kind: "model",
      id: resolved.id,
      source: path,
      ...(effort.kind === "unclear" ? { note: effort.detail } : {}),
    };
  }
  const declared = claudeModelCapabilities(settings, deps.env, resolved.id);
  return {
    kind: "model",
    id: resolved.id,
    source: path,
    thinking: {
      id: effort.id,
      label: effort.label,
      ...(effort.capability ? { capability: effort.capability } : {}),
      ...(declared ? { declared } : {}),
    },
  };
}

// ── Codex ────────────────────────────────────────────────────────────────────

export function codexConfigPath(env: NodeJS.ProcessEnv): string {
  return join(env.CODEX_HOME?.trim() || join(homeDir(env), ".codex"), "config.toml");
}

function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}

function unquoteTomlString(raw: string): string | undefined {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    if (end < 0) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(value.slice(0, end + 1));
      return optionalString(parsed);
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end < 0 ? undefined : optionalString(value.slice(1, end));
  }
  return undefined;
}

/** The top-level `model` and `profile` keys, read before the first table header. */
export function parseCodexDefaults(toml: string): { model?: string; profile?: string } {
  const defaults: { model?: string; profile?: string } = {};
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("[")) {
      break;
    }
    const match = /^(model|profile)\s*=\s*(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const value = unquoteTomlString(match[2]);
    if (value) {
      defaults[match[1] as "model" | "profile"] = value;
    }
  }
  return defaults;
}

export async function resolveCodex(deps: HarnessDeps): Promise<Resolution> {
  const path = codexConfigPath(deps.env);
  let text: string;
  try {
    text = await deps.readFile(path);
  } catch (error) {
    return isMissing(error)
      ? { kind: "none", reason: `${path} not found` }
      : { kind: "error", message: `${path}: ${errorMessage(error)}` };
  }
  const defaults = parseCodexDefaults(text);
  if (defaults.profile) {
    return { kind: "none", reason: `${path} selects profile "${defaults.profile}", which Paseo reads through Codex itself` };
  }
  if (!defaults.model || defaults.model === "default") {
    return { kind: "none", reason: `${path} names no model` };
  }
  return { kind: "model", id: defaults.model, source: path };
}

// ── OpenCode ─────────────────────────────────────────────────────────────────

/** The directory OpenCode reads its global config from, as OpenCode resolves it. */
export function opencodeConfigDir(env: NodeJS.ProcessEnv): string {
  return (
    env.OPENCODE_CONFIG_DIR?.trim() ||
    join(env.XDG_CONFIG_HOME?.trim() || join(homeDir(env), ".config"), "opencode")
  );
}

/** The global config files OpenCode reads. */
export function opencodeConfigPaths(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.OPENCODE_CONFIG?.trim();
  if (explicit) {
    return [explicit];
  }
  const dir = opencodeConfigDir(env);
  return ["opencode.jsonc", "opencode.json", "config.json"].map((file) => join(dir, file));
}

/** The directory Paseo starts `opencode serve` in, resolved the way Paseo resolves its home. */
export function opencodeServerDir(env: NodeJS.ProcessEnv): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  if (raw === "~") {
    return join(homeDir(env), "opencode-home");
  }
  return resolve(raw.startsWith("~/") ? join(homeDir(env), raw.slice(2)) : raw, "opencode-home");
}

/**
 * The project-level config files OpenCode reads for a server started in `directory`: in that
 * directory and in every ancestor up to the root.
 */
export function opencodeProjectPaths(directory: string): string[] {
  const paths: string[] = [];
  for (let dir = resolve(directory); ; dir = dirname(dir)) {
    for (const name of ["opencode.jsonc", "opencode.json"]) {
      paths.push(join(dir, name), join(dir, ".opencode", name));
    }
    if (dirname(dir) === dir) {
      return paths;
    }
  }
}

export function parseOpencodeModel(json: string): string | undefined {
  const parsed: unknown = JSON.parse(json);
  return isRecord(parsed) ? optionalString(parsed.model) : undefined;
}

/**
 * The model an OpenCode server started by Paseo would use by default. OpenCode is asked in the
 * directory Paseo starts `opencode serve` in, with the daemon's own environment, so the global
 * config, the project-level config found from that directory upward and any
 * `OPENCODE_CONFIG_CONTENT` count exactly as they do for the server. When that directory does
 * not exist yet, the nearest existing ancestor stands in for it.
 */
export async function resolveOpencode(deps: HarnessDeps): Promise<Resolution> {
  const command = deps.env.HARNESS_DEFAULT_OPENCODE_BIN?.trim() || "opencode";
  let cwd = opencodeServerDir(deps.env);
  while (!(await deps.exists(cwd))) {
    const parent = dirname(cwd);
    if (parent === cwd) {
      break;
    }
    cwd = parent;
  }
  try {
    const { stdout } = await deps.exec(command, ["debug", "config"], {
      env: deps.env,
      cwd,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    const model = parseOpencodeModel(stdout);
    return model
      ? { kind: "model", id: model, source: "opencode debug config" }
      : { kind: "none", reason: "OpenCode config names no model" };
  } catch (error) {
    return { kind: "error", message: `opencode debug config: ${errorMessage(error)}` };
  }
}

// ── DeepSeek Harness (DSH) ───────────────────────────────────────────────────

/** The DSH home that holds profile directories and the home-level patch layer. */
export function dshHome(env: NodeJS.ProcessEnv): string {
  return env.DSH_HOME?.trim() || join(homeDir(env), ".dsh");
}

/** One DSH profile's user patch file, which overrides the bundle's `agent-default-model`. */
export function dshProfilePatchPath(env: NodeJS.ProcessEnv, profile: string): string {
  return join(dshHome(env), "profiles", profile, "cordis.patch.yml");
}

/** The home-level DSH patch layer, applied after every profile's own patch. */
export function dshHomePatchPath(env: NodeJS.ProcessEnv): string {
  return join(dshHome(env), "cordis.patch.yml");
}

export interface DshDefaultModel {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

function yamlScalar(raw: string): string | undefined {
  let text = raw.trim();
  if (text.startsWith('"')) {
    let end = -1;
    for (let index = 1; index < text.length; index += 1) {
      if (text[index] === "\\") {
        index += 1;
      } else if (text[index] === '"') {
        end = index;
        break;
      }
    }
    if (end < 0) {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(text.slice(0, end + 1));
      return optionalString(parsed);
    } catch {
      return undefined;
    }
  }
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1);
    return end < 0 ? undefined : optionalString(text.slice(1, end));
  }
  // An unquoted YAML scalar ends at a comment introduced by whitespace + '#'.
  text = text.replace(/\s+#.*$/, "").trim();
  return optionalString(text);
}

/**
 * The `agent-default-model` row a DSH profile patch sets: provider, model and optional
 * reasoning effort. Nested preset rows (indented) are ignored; a later row wins, as a
 * later patch layer would.
 */
export function parseDshDefaultModel(yaml: string): DshDefaultModel | undefined {
  let current: Partial<DshDefaultModel> | undefined;
  let found: DshDefaultModel | undefined;
  let inConfig = false;
  for (const rawLine of yaml.split(/\r?\n/)) {
    // Only column-zero rows start a top-level patch entry; nested preset rows are indented.
    if (/^-\s+/.test(rawLine)) {
      const id = /^-\s+id:\s*(.+)$/.exec(rawLine);
      const value = id ? yamlScalar(id[1]) : undefined;
      inConfig = false;
      if (current?.provider && current.model) {
        found = current as DshDefaultModel;
      }
      if (value === "agent-default-model") {
        current = {};
      } else {
        current = undefined;
      }
      continue;
    }
    if (!current) {
      continue;
    }
    if (/^\s+config:\s*(?:#.*)?$/.test(rawLine)) {
      inConfig = true;
      continue;
    }
    if (!inConfig) {
      continue;
    }
    const match = /^\s+(provider|model|reasoningEffort):\s*(.+)$/.exec(rawLine);
    if (!match) {
      continue;
    }
    const value = yamlScalar(match[2]);
    if (!value) {
      continue;
    }
    if (match[1] === "provider" || match[1] === "model") {
      current[match[1]] = value;
    } else {
      current.reasoningEffort = value;
    }
  }
  if (current?.provider && current.model) {
    found = current as DshDefaultModel;
  }
  return found;
}

const DSH_EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** The model id Paseo uses for a DSH route: `provider/model` for dsh-pi, a JSON tuple for dsh-tui. */
export function dshModelId(kind: "pi" | "tui", provider: string, model: string): string {
  return kind === "pi" ? `${provider}/${model}` : JSON.stringify([provider, model]);
}

async function resolveDshProfile(
  deps: HarnessDeps,
  profile: string,
  kind: "pi" | "tui",
): Promise<Resolution> {
  // The profile patch outranks the bundles; the home-level patch outranks the profile.
  const layers = [dshProfilePatchPath(deps.env, profile), dshHomePatchPath(deps.env)];
  let found: DshDefaultModel | undefined;
  let source: string | undefined;
  for (const path of layers) {
    let text: string;
    try {
      text = await deps.readFile(path);
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      return { kind: "error", message: `${path}: ${errorMessage(error)}` };
    }
    const parsed = parseDshDefaultModel(text);
    if (parsed) {
      found = parsed;
      source = path;
    }
  }
  if (!found || !source) {
    return { kind: "none", reason: `DSH profile "${profile}" names no default model` };
  }
  const thinking = found.reasoningEffort
    ? { id: found.reasoningEffort, label: DSH_EFFORT_LABELS[found.reasoningEffort] ?? found.reasoningEffort }
    : undefined;
  return {
    kind: "model",
    id: dshModelId(kind, found.provider, found.model),
    source,
    ...(thinking ? { thinking } : {}),
  };
}

/** The default model of the DSH direct provider, which runs its `paseo` profile (or PASEO_DSH_PROFILE). */
export function resolveDshPi(deps: HarnessDeps): Promise<Resolution> {
  const profile = deps.env.PASEO_DSH_PROFILE?.trim() || "paseo";
  return resolveDshProfile(deps, profile, "pi");
}

/** The default model of the dsh-tui provider, which runs its `acp` profile. */
export function resolveDshTui(deps: HarnessDeps): Promise<Resolution> {
  return resolveDshProfile(deps, "acp", "tui");
}

/** The files whose contents decide the DSH defaults. */
export function dshWatchedPaths(env: NodeJS.ProcessEnv): string[] {
  const piProfile = env.PASEO_DSH_PROFILE?.trim() || "paseo";
  return [
    dshProfilePatchPath(env, piProfile),
    dshProfilePatchPath(env, "acp"),
    dshHomePatchPath(env),
  ];
}

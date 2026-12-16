import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createShownStore,
  memoryShownStore,
  parseShownState,
  shownStatePath,
  type ShownState,
} from "../server/state.ts";

test("parseShownState keeps only valid provider records", () => {
  const parsed = parseShownState(
    JSON.stringify({
      version: 1,
      providers: {
        claude: { original: ["a", "b"], written: ["b", "a"] },
        codex: { original: null, written: ["c"] },
        broken: { written: "nope" },
        mixed: { original: 7, written: ["d"] },
        extra: { original: ["e"], written: ["e", "f"], ignored: true },
      },
    }),
  );
  assert.deepEqual(parsed, {
    claude: { original: ["a", "b"], written: ["b", "a"] },
    codex: { original: null, written: ["c"] },
    extra: { original: ["e"], written: ["e", "f"] },
  });
});

test("parseShownState tolerates missing or malformed content", () => {
  assert.deepEqual(parseShownState("not json"), {});
  assert.deepEqual(parseShownState("[]"), {});
  assert.deepEqual(parseShownState('{"providers":[]}'), {});
});

test("shownStatePath follows PASEO_HOME and falls back to the home directory", () => {
  assert.equal(
    shownStatePath({ PASEO_HOME: "/srv/paseo" }, "paseo-harness-default"),
    "/srv/paseo/plugin-data/paseo-harness-default/shown-models.json",
  );
  assert.match(
    shownStatePath({}, "paseo-harness-default"),
    /\.paseo\/plugin-data\/paseo-harness-default\/shown-models\.json$/,
  );
});

test("createShownStore round-trips records and starts empty when the file is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shown-state-"));
  try {
    const path = join(dir, "nested", "shown-models.json");
    const first = createShownStore(path);
    assert.deepEqual(await first.load(), {});
    const state: ShownState = await first.load();
    state.claude = { original: null, written: ["lead", "other"] };
    await first.save();
    const disk = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(disk, {
      version: 1,
      providers: { claude: { original: null, written: ["lead", "other"] } },
    });

    const second = createShownStore(path);
    assert.deepEqual(await second.load(), {
      claude: { original: null, written: ["lead", "other"] },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createShownStore treats an unreadable file as empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shown-state-"));
  try {
    const path = join(dir, "shown-models.json");
    await writeFile(path, "{broken", "utf8");
    assert.deepEqual(await createShownStore(path).load(), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("memoryShownStore keeps records in memory", async () => {
  const store = memoryShownStore({ claude: { original: null, written: ["lead"] } });
  const state = await store.load();
  assert.deepEqual(state, { claude: { original: null, written: ["lead"] } });
  delete (state as Partial<ShownState>).claude;
  assert.deepEqual(await store.load(), {});
});

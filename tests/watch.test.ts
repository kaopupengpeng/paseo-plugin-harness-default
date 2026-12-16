import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cooldownScheduler, watchPaths } from "../server/watch.ts";

const DEBOUNCE_MS = 20;
const WAIT_MS = 3_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await delay(10);
  }
  return condition();
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "harness-default-watch-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("watchPaths reports a change to a watched file", async () => {
  await withDirectory(async (directory) => {
    const watched = join(directory, "watched.json");
    await writeFile(watched, "one");
    let calls = 0;
    const stop = watchPaths([watched], () => (calls += 1), DEBOUNCE_MS);
    try {
      await writeFile(watched, "two");
      assert.equal(await waitFor(() => calls > 0), true);
    } finally {
      stop();
    }
  });
});

test("watchPaths reports a watched file created after the watch started", async () => {
  await withDirectory(async (directory) => {
    const watched = join(directory, "later.json");
    let calls = 0;
    const stop = watchPaths([watched], () => (calls += 1), DEBOUNCE_MS);
    try {
      await writeFile(watched, "new");
      assert.equal(await waitFor(() => calls > 0), true);
    } finally {
      stop();
    }
  });
});

test("watchPaths ignores other files in the same directory", async () => {
  await withDirectory(async (directory) => {
    const watched = join(directory, "watched.json");
    await writeFile(watched, "one");
    let calls = 0;
    const stop = watchPaths([watched], () => (calls += 1), DEBOUNCE_MS);
    try {
      await writeFile(join(directory, "other.json"), "x");
      await delay(150);
      assert.equal(calls, 0);
      await writeFile(watched, "two");
      assert.equal(await waitFor(() => calls > 0), true);
    } finally {
      stop();
    }
  });
});

test("watchPaths stops reporting once stopped", async () => {
  await withDirectory(async (directory) => {
    const watched = join(directory, "watched.json");
    await writeFile(watched, "one");
    let calls = 0;
    const stop = watchPaths([watched], () => (calls += 1), DEBOUNCE_MS);
    await writeFile(watched, "two");
    assert.equal(await waitFor(() => calls > 0), true);
    stop();
    const before = calls;
    await writeFile(watched, "three");
    await delay(150);
    assert.equal(calls, before);
  });
});

test("watchPaths tolerates a directory that does not exist", async () => {
  let calls = 0;
  const stop = watchPaths(["/nonexistent-harness-default/dir/file.json"], () => (calls += 1), DEBOUNCE_MS);
  stop();
  assert.equal(calls, 0);
});

const COOLDOWN_MS = 400;

test("cooldownScheduler runs a request at once and defers one that arrives during the cooldown", async () => {
  const order: string[] = [];
  const gate = cooldownScheduler(COOLDOWN_MS);
  try {
    gate.request(() => order.push("first"));
    assert.deepEqual(order, ["first"]);
    gate.request(() => order.push("second"));
    assert.deepEqual(order, ["first"], "a request inside the cooldown waits");
    assert.equal(await waitFor(() => order.length === 2), true);
    assert.deepEqual(order, ["first", "second"]);
  } finally {
    gate.stop();
  }
});

test("cooldownScheduler collapses requests made during the cooldown into the latest one", async () => {
  const order: string[] = [];
  const gate = cooldownScheduler(COOLDOWN_MS);
  try {
    gate.request(() => order.push("first"));
    gate.request(() => order.push("second"));
    gate.request(() => order.push("third"));
    assert.equal(await waitFor(() => order.length >= 2), true);
    await delay(COOLDOWN_MS + 150);
    assert.deepEqual(order, ["first", "third"]);
  } finally {
    gate.stop();
  }
});

test("cooldownScheduler stop() cancels a deferred request", async () => {
  const order: string[] = [];
  const gate = cooldownScheduler(COOLDOWN_MS);
  gate.request(() => order.push("first"));
  gate.request(() => order.push("second"));
  gate.stop();
  await delay(COOLDOWN_MS + 200);
  assert.deepEqual(order, ["first"]);
});

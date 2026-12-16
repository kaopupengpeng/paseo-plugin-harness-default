import { dirname } from "node:path";
import type { ExecOptions, HarnessDeps } from "../server/harness.ts";

export interface FakeOptions {
  env?: NodeJS.ProcessEnv;
  files?: Record<string, string>;
  /** Directories that exist. Every directory holding a file in `files`, and the root, exist too. */
  dirs?: string[];
  /** stdout of `opencode debug config`. */
  stdout?: { debug?: string };
  execError?: Error;
}

export interface FakeHarness extends HarnessDeps {
  calls: Array<{ command: string; args: string[]; options?: ExecOptions }>;
}

/** A `HarnessDeps` backed by in-memory files and canned command output. */
export function fakeDeps(options: FakeOptions = {}): FakeHarness {
  const calls: Array<{ command: string; args: string[]; options?: ExecOptions }> = [];
  const directories = new Set<string>(["/", ...(options.dirs ?? [])]);
  for (const file of Object.keys(options.files ?? {})) {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      directories.add(dir);
      if (dirname(dir) === dir) {
        break;
      }
    }
  }
  return {
    calls,
    env: options.env ?? { HOME: "/home/u" },
    readFile: async (path) => {
      const text = options.files?.[path];
      if (text === undefined) {
        throw Object.assign(new Error(`ENOENT: no such file ${path}`), { code: "ENOENT" });
      }
      return text;
    },
    exists: async (path) => directories.has(path),
    exec: async (command, args, execOptions) => {
      calls.push({ command, args, options: execOptions });
      if (options.execError) {
        throw options.execError;
      }
      return { stdout: options.stdout?.debug ?? "" };
    },
  };
}

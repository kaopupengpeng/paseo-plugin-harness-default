import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const harnessDefaultStatus = defineSubscription({
  name: "harness-default.status",
  input: z.object({}),
  event: z.object({
    at: z.string(),
    ok: z.boolean(),
    providers: z.array(
      z.object({
        provider: z.string(),
        outcome: z.enum(["pinned", "already", "cleared", "skipped", "error", "absent"]),
        model: z.string().nullable(),
        detail: z.string(),
      }),
    ),
  }),
});

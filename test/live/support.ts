import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Live tests call a real model, so they run only when asked to:
 * `pnpm test:live`. The key comes from the environment or from the
 * project's `.env`.
 */
export const live = process.env.LEGION_LIVE_TESTS === "1";

export function answerText(outcome: object): string {
  const result = "result" in outcome ? outcome.result : undefined;
  return typeof result === "string" ? result : (JSON.stringify(result) ?? "");
}

if (live) {
  const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
  if (!process.env.OPENAI_API_KEY && existsSync(envFile)) process.loadEnvFile(envFile);
  // A base URL exported for some other tool would send this key elsewhere.
  delete process.env.OPENAI_BASE_URL;
  if (!process.env.OPENAI_API_KEY) throw new Error("live tests need OPENAI_API_KEY");
}

import { MockLanguageModelV4 } from "ai/test";
import { registerProvider } from "../../src/index.js";

// The default suite is offline: an agent left on the default model fails
// loudly instead of reaching for the network.
if (!process.env.LEGION_LIVE_TESTS) {
  registerProvider(
    "openai",
    (modelId) =>
      new MockLanguageModelV4({
        doGenerate: async () => {
          throw new Error(`the offline test suite asked for the model openai:${modelId}`);
        },
      }),
  );
}

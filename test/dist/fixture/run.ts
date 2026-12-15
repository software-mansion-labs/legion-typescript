// A whole application in one file: a tool, an agent, a scripted model, one
// run. Prints what the model was shown and what the run returned, as JSON.
import { defineAgent, execute, javascriptSandbox, Vault } from "@swmansion/legion";
import { OrdersTool } from "./orders-tool.js";

const script = [
  {
    action: "eval_and_continue",
    code: `
      const orders = await OrdersTool.myOrders();
      const hoodie = orders.find((order) => order.items.some((item) => item.toLowerCase().includes("hoodie")));
      tracking = hoodie ? await OrdersTool.track(hoodie.id) : "no hoodie in recent orders";
      return tracking;
    `,
    result: "",
  },
  { action: "return", code: "", result: "It shipped on Monday." },
];
const told: unknown[] = [];

const SupportAgent = defineAgent({
  name: "SupportAgent",
  description: "Helps a signed-in customer with their orders.",
  tools: [OrdersTool],
  model: async (request) => {
    told.push(request.messages.at(-1)?.content);
    return { object: script.shift() };
  },
});

const result = await Vault.run({ currentUser: "ada" }, () =>
  execute(SupportAgent, "Where's my hoodie?"),
);

console.log(JSON.stringify({ result, told, description: OrdersTool.describe(javascriptSandbox) }));

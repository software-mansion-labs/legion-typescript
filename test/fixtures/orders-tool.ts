import { defineTool, Vault } from "../../src/index.js";
import { ordersOf } from "./orders-data.js";

interface Order {
  id: number;
  items: string[];
  status: "shipped" | "processing";
}

export const OrdersTool = defineTool({
  name: "OrdersTool",
  functions: {
    /** The signed-in customer's orders, newest first. */
    myOrders(): Order[] {
      return ordersOf(Vault.fetch<string>("currentUser"));
    },

    /**
     * Carrier tracking status of one of the customer's orders.
     * Throws when the order is not theirs.
     */
    async track(orderId: number): Promise<{ status: Order["status"]; eta: string }> {
      const order = ordersOf(Vault.fetch<string>("currentUser")).find(({ id }) => id === orderId);
      if (!order) throw new Error(`no order ${orderId} for this customer`);
      return { status: order.status, eta: "tomorrow" };
    },
  },
});

import { defineTool, Vault } from "@swmansion/legion";

interface Order {
  id: number;
  items: string[];
}

const ORDERS: Record<string, Order[]> = {
  ada: [
    { id: 7, items: ["Mug"] },
    { id: 3, items: ["Hoodie", "Socks"] },
  ],
};

export const OrdersTool = defineTool({
  name: "OrdersTool",
  functions: {
    /** The signed-in customer's orders, newest first. */
    myOrders(): Order[] {
      return ORDERS[Vault.fetch<string>("currentUser")] ?? [];
    },

    /**
     * Carrier tracking status of one of the customer's orders.
     * Throws when the order is not theirs.
     */
    track: async (orderId: number): Promise<string> => {
      const order = ORDERS[Vault.fetch<string>("currentUser")]?.find(({ id }) => id === orderId);
      if (!order) throw new Error(`no order ${orderId} for this customer`);
      return `order ${orderId} shipped on Monday`;
    },
  },
});

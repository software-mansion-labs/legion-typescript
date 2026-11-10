// Stands in for the application's own data layer: the tool file is what the
// model reads, this file is not.
export interface StoredOrder {
  id: number;
  items: string[];
  status: "shipped" | "processing";
}

const ORDERS: Record<string, StoredOrder[]> = {
  ada: [
    { id: 7, items: ["Mug"], status: "processing" },
    { id: 3, items: ["Hoodie", "Socks"], status: "shipped" },
  ],
};

export function ordersOf(user: string): StoredOrder[] {
  return ORDERS[user] ?? [];
}

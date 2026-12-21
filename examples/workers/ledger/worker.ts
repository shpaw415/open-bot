type Order = { id: string; amount: number }
type Action = { effect: "database.receipt"; row: Order }
type Env = { receipt(order: Order): Action }

export default function record(order: Order, env: Env): Action {
  if (!order.id || order.amount < 1) throw new Error("Invalid order")
  return env.receipt(order)
}

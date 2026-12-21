type Order = { id: string; amount: number }
type Action = { binding: "LEDGER"; operation: "record"; input: Order }
type Env = { LEDGER: { record(order: Order): Action } }

export default function intake(order: Order, env: Env): Action {
  if (!order.id || order.amount < 1) throw new Error("Invalid order")
  return env.LEDGER.record(order)
}

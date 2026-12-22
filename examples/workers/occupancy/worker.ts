type Input = {
  version: 2
  room: string
  count: number
  peak: number
  method: "increment" | "decrement" | "reset"
  amount: number
  alarm: boolean
  alarms: boolean
}
type Change = { count: number; alarmMs: number }
type Room = { commit(change: Change): Change & { effect: "object.commit" } }
type Env = { ROOMS: { getByName(name: string): Room } }

export default function occupancy(input: Input, env: Env) {
  const room = env.ROOMS.getByName(input.room)
  if (input.method === "reset") return room.commit({ count: 0, alarmMs: 0 })
  const delta = input.method === "increment" ? input.amount : -input.amount
  return room.commit({
    count: input.count + delta,
    alarmMs: input.alarms ? 60_000 : -1,
  })
}

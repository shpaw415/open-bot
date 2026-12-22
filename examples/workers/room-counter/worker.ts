type Input = { room: string; count: number; amount: number; alarm: boolean }
type Change = { count: number; alarmMs: number }
type Proposal = Change & { effect: "object.commit" }
type Room = { commit(change: Change): Proposal }
type Env = { ROOMS: { getByName(name: string): Room } }

export default function counter(input: Input, env: Env): Proposal {
  const room = env.ROOMS.getByName(input.room)
  if (input.alarm) return room.commit({ count: 0, alarmMs: 0 })
  return room.commit({ count: input.count + input.amount, alarmMs: 60_000 })
}

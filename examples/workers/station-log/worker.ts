type Reading = { station: string; temperature: number; online: boolean }
type Insert = { effect: "database.receipt"; row: Reading }
type Env = { receipt(row: Reading): Insert }

export default function save(reading: Reading, env: Env): Insert {
  if (!reading.station) throw new Error("Missing station")
  return env.receipt({ ...reading, station: reading.station.toUpperCase() })
}

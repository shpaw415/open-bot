type Report = { device: string; degrees: number; connected: boolean }
type Observation = { station: string; temperature: number; online: boolean }
type Call = { binding: "LOG"; operation: "observe"; input: Observation }
type Env = { LOG: { observe(input: Observation): Call } }

export default function receive(report: Report, env: Env): Call {
  return env.LOG.observe({
    station: report.device.trim(),
    temperature: report.degrees,
    online: report.connected,
  })
}

export default function handle(input: {
  handler: string
  body: string
  data: string
}) {
  if (input.handler === "increment") {
    const { count, amount } = JSON.parse(input.body)
    return { count: count + amount }
  }
  const notes: string[] = JSON.parse(input.data)
  if (input.handler === "search") {
    const { query } = JSON.parse(input.body)
    return { notes: notes.filter((note) => note.includes(query)) }
  }
  return { notes }
}

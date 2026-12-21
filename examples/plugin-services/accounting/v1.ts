export default {
  quote({ cents }: { cents: number }) {
    return { total: cents + Math.round(cents / 10) }
  },
}

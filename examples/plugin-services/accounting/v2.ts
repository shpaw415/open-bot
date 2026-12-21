export default {
  quote({ cents, taxBasisPoints }: { cents: number; taxBasisPoints: number }) {
    return { total: cents + Math.round((cents * taxBasisPoints) / 10_000) }
  },
}

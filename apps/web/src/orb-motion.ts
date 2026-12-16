// Both setup canvases target 30 Hz. Core count alone misses slow phones
// and software rendering. Step down once per mount to avoid quality flicker.
export function motionBudget() {
  let misses = 0
  return {
    light: navigator.hardwareConcurrency <= 4,
    adapt(gapMs: number) {
      if (this.light) return false
      misses = gapMs > 45 ? misses + 1 : Math.max(0, misses - 1)
      if (misses < 5) return false
      this.light = true
      return true
    },
  }
}

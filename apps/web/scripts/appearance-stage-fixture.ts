// Build the two host entry points together so the browser exercises the same
// registration, replacement and disposal path as the dashboard.
export { mountAppearanceEffects } from "../src/appearance-effects"
export { playNotifySound } from "../src/notify-sound"

import { GlobalRegistrator } from "@happy-dom/global-registrator"
GlobalRegistrator.register({ url: "http://localhost/" })
Object.assign(globalThis, {WebSocket: class extends EventTarget {close() {}}})

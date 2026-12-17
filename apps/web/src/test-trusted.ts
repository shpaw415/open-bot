export function trustedClick(el: Element) {
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true })
  Object.defineProperty(ev, "isTrusted", { value: true })
  el.dispatchEvent(ev)
}

export function trustedSubmit(form: HTMLFormElement) {
  const ev = new Event("submit", { bubbles: true, cancelable: true })
  Object.defineProperty(ev, "isTrusted", { value: true })
  form.dispatchEvent(ev)
}

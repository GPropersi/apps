// True when keyboard focus has nowhere to be: nothing is focused, the body is, or the focused element left the page.
export function isLost(a: Element | null): boolean {
  return a === null || a === document.body || !a.isConnected;
}

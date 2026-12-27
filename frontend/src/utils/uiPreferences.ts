// UI preferences are optional. A browser that rejects storage must still be
// able to launch, choose a language and work with its library for this session.
export function readUiPreference(key: string) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

export function writeUiPreference(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* Keep the in-memory choice. */ }
}

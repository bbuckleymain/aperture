// Minimal browser globals so UI modules can be imported under Bun.
const store: Record<string, string> = {};
(globalThis as any).window = Object.assign(globalThis, {
  addEventListener() {},
  matchMedia: undefined,
  localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v), clear() {} },
  location: { search: "", hash: "" },
});

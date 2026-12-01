// Theme presets and the code that applies appearance settings to <html>.
// Flat surfaces: elevation is a lightness step, never a drop effect or a border on a card.
// The accent marks data (progress, live, unread), never buttons, tabs or navigation.
// Every preset keeps text, muted and faint text >= 4.5:1 on every surface and the
// accent >= 4.5:1 on the ground (checked by ui/test/themes.test.ts).

const TINTS = {
  "--c0": "oklch(0.74 0.12 25)",
  "--c1": "oklch(0.8 0.12 80)",
  "--c2": "oklch(0.78 0.13 145)",
  "--c3": "oklch(0.78 0.1 210)",
  "--c4": "oklch(0.74 0.12 295)",
  "--c5": "oklch(0.76 0.13 350)",
};
const TINTS_LIGHT = {
  "--c0": "oklch(0.5 0.15 25)",
  "--c1": "oklch(0.5 0.12 80)",
  "--c2": "oklch(0.48 0.13 145)",
  "--c3": "oklch(0.5 0.1 210)",
  "--c4": "oklch(0.5 0.15 295)",
  "--c5": "oklch(0.5 0.16 350)",
};

const dark = (o) => ({
  "--ground": o.ground,
  "--surface": o.surface,
  "--raised": o.raised,
  "--border": o.border,
  "--control": o.control,
  "--text": "#ffffff",
  "--muted": "#b4b4b4",
  "--faint": "#949494",
  "--accent": o.accent,
  "--negative": "#ff6b70",
  "--warning": "#e5a93b",
  ...TINTS,
});

export const THEMES = {
  trueblack: {
    name: "True black",
    scheme: "dark",
    accent: { l: 0.8, c: 0.13, h: 183 },
    vars: dark({ ground: "#000000", surface: "#111111", raised: "#2a2a2a", border: "#1a1a1a", control: "#444444", accent: "oklch(0.8 0.13 183)" }),
  },
  graphite: {
    name: "Graphite",
    scheme: "dark",
    accent: { l: 0.8, c: 0.13, h: 183 },
    vars: dark({ ground: "#0e0e10", surface: "#18181b", raised: "#2b2b30", border: "#222226", control: "#4a4a50", accent: "oklch(0.8 0.13 183)" }),
  },
  daylight: {
    name: "Daylight",
    scheme: "light",
    accent: { l: 0.5, c: 0.11, h: 185 },
    vars: {
      "--ground": "#ffffff",
      "--surface": "#f4f4f4",
      "--raised": "#e6e6e6",
      "--border": "#e9e9e9",
      "--control": "#b9b9b9",
      "--text": "#0d0d0d",
      "--muted": "#4d4d4d",
      "--faint": "#595959",
      "--accent": "oklch(0.5 0.11 185)",
      "--negative": "#c42b31",
      "--warning": "#8a5a00",
      ...TINTS_LIGHT,
    },
  },
  projector: {
    name: "Projector",
    scheme: "dark",
    accent: { l: 0.82, c: 0.15, h: 80 },
    vars: dark({ ground: "#0e0d0c", surface: "#181716", raised: "#2c2a28", border: "#211f1d", control: "#4b4845", accent: "oklch(0.82 0.15 80)" }),
  },
  fedora: {
    name: "Fedora",
    scheme: "dark",
    accent: { l: 0.78, c: 0.13, h: 250 },
    vars: dark({ ground: "#080b12", surface: "#10151f", raised: "#222a38", border: "#182030", control: "#3f4a5e", accent: "oklch(0.78 0.13 250)" }),
  },
  moss: {
    name: "Moss",
    scheme: "dark",
    accent: { l: 0.84, c: 0.17, h: 130 },
    vars: dark({ ground: "#090c0a", surface: "#121612", raised: "#252b25", border: "#1a201a", control: "#444c44", accent: "oklch(0.84 0.17 130)" }),
  },
};

export const ACCENT_HUES = [
  { name: "Teal", h: 183 },
  { name: "Amber", h: 80 },
  { name: "Lime", h: 130 },
  { name: "Blue", h: 250 },
  { name: "Pink", h: 350 },
  { name: "Coral", h: 25 },
];

function customVars(c) {
  const mix = (a, b, p) => `color-mix(in oklab, ${a}, ${b} ${p}%)`;
  return {
    "--ground": c.bg,
    "--surface": mix(c.bg, c.text, 7),
    "--raised": mix(c.bg, c.text, 16),
    "--border": mix(c.bg, c.text, 10),
    "--control": mix(c.bg, c.text, 30),
    "--text": c.text,
    "--muted": mix(c.text, c.bg, 22),
    "--faint": mix(c.text, c.bg, 34),
    "--accent": c.accent,
    "--negative": "#ff6b70",
    "--warning": "#e5a93b",
    ...TINTS,
  };
}

export function resolveThemeId(id, prefersDark) {
  if (id === "system") return prefersDark ? "trueblack" : "daylight";
  return id;
}

export function themeVars(a, prefersDark = true) {
  const id = resolveThemeId(a.theme, prefersDark);
  if (id === "custom") return { scheme: "dark", vars: customVars(a.custom) };
  const t = THEMES[id] || THEMES.trueblack;
  const vars = { ...t.vars };
  if (a.hue != null) vars["--accent"] = `oklch(${t.accent.l} ${t.accent.c} ${a.hue})`;
  return { scheme: t.scheme, vars };
}

const mq = window.matchMedia?.("(prefers-color-scheme: dark)");

export function applyAppearance(a) {
  const root = document.documentElement;
  const { scheme, vars } = themeVars(a, mq ? mq.matches : true);
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  root.style.colorScheme = scheme;
  root.dataset.theme = a.theme;
  root.dataset.density = a.density;
  root.dataset.poster = a.poster;
  root.dataset.radius = a.radius;
  root.dataset.font = a.font === "system" ? "system" : "inter";
  if (a.motion === "system") delete root.dataset.motion;
  else root.dataset.motion = a.motion;
  // A television is watched from a sofa, so the same scale is one step larger there.
  const tv = root.classList.contains("tv") ? 1.15 : 1;
  root.style.fontSize = `${(16 * a.scale * tv) / 100}px`;
  root.style.setProperty("--cue-size", `${1.6 * (a.subSize / 100)}rem`);
}

if (mq) mq.addEventListener?.("change", () => window.dispatchEvent(new Event("aperture:scheme")));

import "./_stub";
import { expect, test } from "bun:test";

const { THEMES, themeVars } = await import("../src/themes.js");

// Colour -> relative luminance (WCAG). Handles #rrggbb and oklch().
function lin(c: number) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function lum(css: string): number {
  const hex = css.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return 0.2126 * lin(((n >> 16) & 255) / 255) + 0.7152 * lin(((n >> 8) & 255) / 255) + 0.0722 * lin((n & 255) / 255);
  }
  const m = css.match(/oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/);
  if (!m) throw new Error("unsupported colour " + css);
  const [L, C, h] = [+m[1], +m[2], (+m[3] * Math.PI) / 180];
  const a = C * Math.cos(h), b = C * Math.sin(h);
  const l_ = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ].map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

test("the contrast function is sane", () => {
  expect(ratio("#000000", "#ffffff")).toBeCloseTo(21, 0);
  expect(ratio("#777777", "#777777")).toBeCloseTo(1, 5);
});

for (const [id, t] of Object.entries<any>(THEMES)) {
  test(`${id}: text, muted and faint pass AA on every surface`, () => {
    const v = t.vars;
    for (const bg of ["--ground", "--surface", "--raised"]) {
      for (const fg of ["--text", "--muted", "--faint"]) {
        expect(ratio(v[fg], v[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  test(`${id}: the data accent reads on ground and surface`, () => {
    const v = t.vars;
    expect(ratio(v["--accent"], v["--ground"])).toBeGreaterThanOrEqual(4.5);
    expect(ratio(v["--accent"], v["--surface"])).toBeGreaterThanOrEqual(4.5);
    expect(ratio(v["--negative"], v["--ground"])).toBeGreaterThanOrEqual(4.5);
  });
  test(`${id}: identity tints read on the surface`, () => {
    for (let i = 0; i < 6; i++) expect(ratio(t.vars[`--c${i}`], t.vars["--surface"])).toBeGreaterThanOrEqual(4.5);
  });
}

test("hue override keeps the theme's accent lightness", () => {
  const { vars } = themeVars({ theme: "trueblack", hue: 130, custom: {} }, true);
  expect(vars["--accent"]).toBe("oklch(0.8 0.13 130)");
});

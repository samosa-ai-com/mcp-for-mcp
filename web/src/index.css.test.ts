import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cssPath = resolve(process.cwd(), "src/index.css");
const css = readFileSync(cssPath, "utf8");

function tokensFor(selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
  if (!match) throw new Error(`Missing CSS block for ${selector}`);
  const tokens: Record<string, string> = {};
  const declRe = /--([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  let decl: RegExpExecArray | null;
  while ((decl = declRe.exec(match[1])) !== null) {
    tokens[decl[1]] = decl[2].toLowerCase();
  }
  return tokens;
}

const light = tokensFor(":root");
const dark = tokensFor(".dark");

function toRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function tintOver(color: string, background: string, alpha = 0.1): string {
  const fg = toRgb(color);
  const bg = toRgb(background);
  const blended = fg.map((channel, i) =>
    Math.round(channel * alpha + bg[i] * (1 - alpha))
  );
  return (
    "#" +
    blended.map((channel) => channel.toString(16).padStart(2, "0")).join("")
  );
}

describe("index.css contrast", () => {
  const themes: Array<[string, Record<string, string>]> = [
    ["light", light],
    ["dark", dark],
  ];

  for (const [name, tokens] of themes) {
    it(`${name} theme text tokens meet WCAG AA (4.5:1) on surfaces`, () => {
      const foregrounds = [
        "status-healthy",
        "status-degraded",
        "status-failed",
        "muted-foreground",
        "code-key",
        "code-string",
        "code-token",
        "code-keyword",
      ];
      const surfaces = ["card", "background", "muted"];
      for (const fg of foregrounds) {
        expect(tokens[fg], `missing --${fg} in ${name}`).toBeDefined();
        for (const bg of surfaces) {
          expect(tokens[bg], `missing --${bg} in ${name}`).toBeDefined();
          const ratio = contrast(tokens[fg], tokens[bg]);
          expect(
            ratio,
            `${name} --${fg} on --${bg}: ${ratio.toFixed(2)}`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`${name} theme status colours meet 4.5:1 on their 10% tint over --card and --muted`, () => {
      for (const status of [
        "status-healthy",
        "status-degraded",
        "status-failed",
      ]) {
        for (const surface of ["card", "muted"]) {
          const tint = tintOver(tokens[status], tokens[surface], 0.1);
          const ratio = contrast(tokens[status], tint);
          expect(
            ratio,
            `${name} --${status} on 10% tint over --${surface}: ${ratio.toFixed(2)}`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
});

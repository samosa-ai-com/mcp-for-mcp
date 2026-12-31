import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = resolve(process.cwd(), "src");
const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(
  (name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx")
);

function offenders(pattern: RegExp): string[] {
  return files.flatMap((name) =>
    readFileSync(join(srcDir, name), "utf8")
      .split("\n")
      .flatMap((line, i) =>
        [...line.matchAll(pattern)].map((m) => `${name}:${i + 1} ${m[0]}`)
      )
  );
}

describe("design scale", () => {
  it("uses only the four text sizes (text-xs, text-sm, text-base, text-2xl)", () => {
    expect(offenders(/\btext-(?:\[[\d.]+(?:px|rem|em)\]|lg|xl|[3-9]xl)(?![\w-])/g)).toEqual([]);
  });

  it("uses only the shared corner sizes (rounded-sm, -md, -lg, -full, -none)", () => {
    expect(
      offenders(/\brounded(?:-[trbl]{1,2})?-(?:\[[^\]]+\]|xs|xl|[2-4]xl)(?![\w-])/g)
    ).toEqual([]);
  });
});

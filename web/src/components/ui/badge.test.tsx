import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Badge, type BadgeProps } from "./badge";

const VARIANTS: NonNullable<BadgeProps["variant"]>[] = [
  "default",
  "secondary",
  "outline",
  "healthy",
  "degraded",
  "failed",
];

describe("Badge", () => {
  afterEach(() => cleanup());

  it("does not render a pill: no border, background or padding classes", () => {
    for (const variant of VARIANTS) {
      const { container, unmount } = render(<Badge variant={variant}>Label</Badge>);
      const badge = container.querySelector("span");
      expect(badge).not.toBeNull();
      const classes = (badge?.className ?? "")
        .split(/\s+/)
        .filter((token) => token.length > 0 && !token.startsWith("before:"));
      const forbidden = classes.filter((token) =>
        /^(border|bg|px-|py-|p-|pt-|pb-|pl-|pr-|rounded)/.test(token)
      );
      expect(
        forbidden,
        `variant ${variant} has pill classes: ${forbidden.join(", ")}`
      ).toEqual([]);
      unmount();
    }
  });
});

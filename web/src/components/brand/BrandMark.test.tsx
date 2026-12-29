import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BrandMark } from "./BrandMark";
import { LoginGate } from "@/features/shell/LoginGate";

describe("BrandMark", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders decorative svg with aria-hidden when title is omitted", () => {
    const { container } = render(<BrandMark className="h-6 w-6" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).not.toHaveAttribute("role");
  });

  it("renders accessible img role and title when title is provided", () => {
    render(<BrandMark title="MCP for MCP logo" tone="mono" />);
    const img = screen.getByRole("img", { name: "MCP for MCP logo" });
    expect(img).toBeInTheDocument();
    expect(img.querySelector("title")).toHaveTextContent("MCP for MCP logo");
  });

  it("replaces Activity heartbeat icon in LoginGate while keeping MCP for MCP text", () => {
    const { container } = render(
      <LoginGate lanModeEnabled={false} onSuccess={() => {}} />
    );
    expect(screen.getByText("MCP for MCP")).toBeInTheDocument();
    expect(container.querySelector(".lucide-activity")).toBeNull();
    expect(container.querySelector('svg[viewBox="0 0 24 24"]')).not.toBeNull();
  });
});

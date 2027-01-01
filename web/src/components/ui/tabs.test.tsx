import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TabPanel, Tabs } from "./tabs";

type TabValue = "one" | "two" | "three";

const ITEMS = [
  { value: "one" as const, label: "One", panelId: "panel-one" },
  { value: "two" as const, label: "Two", panelId: "panel-two" },
  { value: "three" as const, label: "Three" },
];

function ControlledTabs() {
  const [value, setValue] = useState<TabValue>("one");
  return (
    <Tabs label="Sections" value={value} onValueChange={setValue} items={ITEMS} />
  );
}

describe("Tabs", () => {
  afterEach(() => cleanup());

  it("renders a labelled tablist with roving tabindex and aria-controls", () => {
    render(<ControlledTabs />);

    const tablist = screen.getByRole("tablist", { name: "Sections" });
    expect(tablist).toBeInTheDocument();
    expect(tablist).toHaveAttribute("aria-label", "Sections");

    const one = screen.getByRole("tab", { name: "One" });
    const two = screen.getByRole("tab", { name: "Two" });
    const three = screen.getByRole("tab", { name: "Three" });

    expect(one).toHaveAttribute("aria-selected", "true");
    expect(one).toHaveAttribute("tabindex", "0");
    expect(one).toHaveAttribute("aria-controls", "panel-one");
    expect(two).toHaveAttribute("aria-selected", "false");
    expect(two).toHaveAttribute("tabindex", "-1");
    expect(two).toHaveAttribute("aria-controls", "panel-two");
    expect(three).not.toHaveAttribute("aria-controls");
  });

  it("selects a tab on click", () => {
    render(<ControlledTabs />);

    fireEvent.click(screen.getByRole("tab", { name: "Two" }));

    expect(screen.getByRole("tab", { name: "Two" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByRole("tab", { name: "One" })).toHaveAttribute(
      "aria-selected",
      "false"
    );
  });

  it("fades an overflowing edge and keeps the selected tab in view", () => {
    render(<ControlledTabs />);

    const tablist = screen.getByRole("tablist", { name: "Sections" });
    Object.defineProperty(tablist, "scrollWidth", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(tablist, "clientWidth", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(tablist, "scrollLeft", {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent(window, new Event("resize"));

    expect(tablist).toHaveAttribute("data-edge-fade", "right");

    const two = screen.getByRole("tab", { name: "Two" });
    Object.defineProperty(two, "offsetLeft", { configurable: true, value: 220 });
    Object.defineProperty(two, "offsetWidth", { configurable: true, value: 100 });
    fireEvent.click(two);

    expect(tablist.scrollLeft).toBe(120);
    expect(tablist).toHaveAttribute("data-edge-fade", "both");
  });

  it("supports ArrowLeft/ArrowRight wrapping, Home, and End with focus following selection", () => {
    render(<ControlledTabs />);

    const one = screen.getByRole("tab", { name: "One" });
    const two = screen.getByRole("tab", { name: "Two" });
    const three = screen.getByRole("tab", { name: "Three" });

    one.focus();
    fireEvent.keyDown(one, { key: "ArrowLeft" });
    expect(three).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(three);

    fireEvent.keyDown(three, { key: "ArrowRight" });
    expect(one).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(one);

    fireEvent.keyDown(one, { key: "End" });
    expect(three).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(three);

    fireEvent.keyDown(three, { key: "Home" });
    expect(one).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(one);

    fireEvent.keyDown(one, { key: "ArrowRight" });
    expect(two).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(two);
  });

  it("generates stable tab ids and pairs with TabPanel aria-labelledby", () => {
    render(
      <>
        <Tabs
          idPrefix="demo"
          label="Demo"
          value="one"
          onValueChange={() => {}}
          items={[{ value: "one", label: "One", panelId: "demo-panel-one" }]}
        />
        <TabPanel id="demo-panel-one" labelledBy="demo-tab-one">
          Panel body
        </TabPanel>
      </>
    );

    const tab = screen.getByRole("tab", { name: "One" });
    const panel = screen.getByRole("tabpanel", { name: "One" });
    expect(tab).toHaveAttribute("id", "demo-tab-one");
    expect(tab).toHaveAttribute("aria-controls", "demo-panel-one");
    expect(panel).toHaveAttribute("id", "demo-panel-one");
    expect(panel).toHaveAttribute("aria-labelledby", "demo-tab-one");
  });
});

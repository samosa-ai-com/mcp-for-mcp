import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Download } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Menu, type MenuAction } from "./menu";

function makeItems(overrides: Partial<Record<string, () => void>> = {}) {
  const onRestart = overrides.Restart ?? vi.fn();
  const onEdit = overrides.Edit ?? vi.fn();
  const onDelete = overrides.Delete ?? vi.fn();
  const items: MenuAction[] = [
    { label: "Restart", onSelect: onRestart },
    { label: "Edit", onSelect: onEdit },
    { label: "Delete", destructive: true, onSelect: onDelete },
  ];
  return { items, onRestart, onEdit, onDelete };
}

describe("Menu", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("opens in a fixed portal and focuses the first enabled item", () => {
    const { onRestart, onEdit, onDelete } = makeItems();
    const items: MenuAction[] = [
      { label: "Restart", disabled: true, onSelect: onRestart },
      { label: "Edit", onSelect: onEdit },
      { label: "Delete", destructive: true, onSelect: onDelete },
    ];
    render(<Menu label="More actions for GitHub MCP" items={items} />);

    const trigger = screen.getByRole("button", {
      name: "More actions for GitHub MCP",
    });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveStyle({ position: "fixed" });
    expect(menu).toHaveClass(
      "bg-popover",
      "border",
      "border-border",
      "rounded-md",
      "shadow-lg"
    );
    expect(
      screen.getByRole("menuitem", { name: "Restart" })
    ).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Edit" })).toHaveFocus();
    expect(
      screen.getByRole("menuitem", { name: "Delete" })
    ).toHaveClass("text-status-failed");
  });

  it("moves focus with arrows, Home, End and typeahead, wrapping and skipping disabled items", () => {
    const { onRestart, onEdit, onDelete } = makeItems();
    const items: MenuAction[] = [
      { label: "Restart", disabled: true, onSelect: onRestart },
      { label: "Edit", onSelect: onEdit },
      { label: "Delete", onSelect: onDelete },
    ];
    render(<Menu label="More actions" items={items} />);
    const trigger = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(trigger);

    const edit = screen.getByRole("menuitem", { name: "Edit" });
    const remove = screen.getByRole("menuitem", { name: "Delete" });
    expect(edit).toHaveFocus();

    fireEvent.keyDown(edit, { key: "ArrowDown" });
    expect(remove).toHaveFocus();
    fireEvent.keyDown(remove, { key: "ArrowDown" });
    expect(edit).toHaveFocus();
    fireEvent.keyDown(edit, { key: "ArrowUp" });
    expect(remove).toHaveFocus();
    fireEvent.keyDown(remove, { key: "Home" });
    expect(edit).toHaveFocus();
    fireEvent.keyDown(edit, { key: "End" });
    expect(remove).toHaveFocus();
    fireEvent.keyDown(remove, { key: "e" });
    expect(edit).toHaveFocus();
  });

  it("activates with Enter and Space, and closes on Escape with focus returned to trigger", () => {
    const { items, onRestart, onEdit, onDelete } = makeItems();
    render(<Menu label="More actions" items={items} />);
    const trigger = screen.getByRole("button", { name: "More actions" });

    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: " " });
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("closes on Tab, outside click, resize and when scrolling moves its button", () => {
    const { items } = makeItems();
    render(<Menu label="More actions" items={items} />);
    const trigger = screen.getByRole("button", { name: "More actions" });

    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.scroll(document.body);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
      { top: -40, left: 0 } as DOMRect
    );
    fireEvent.scroll(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("renders a labelled, outlined trigger when one is requested", () => {
    const onSelect = vi.fn();
    render(
      <Menu
        label="Export"
        triggerLabel="Export"
        triggerIcon={Download}
        triggerVariant="outline"
        items={[{ label: "JSONL", onSelect }]}
      />
    );

    const trigger = screen.getByRole("button", { name: "Export" });
    expect(trigger).toHaveClass("border", "border-border", "text-sm");
    expect(trigger).toHaveTextContent("Export");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: "JSONL" })).toBeInTheDocument();
  });

  it("flips upwards near the bottom of the window and stays inside sideways", () => {
    const { items } = makeItems();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.getAttribute("role") === "menu") {
          return {
            top: 0,
            bottom: 120,
            left: 0,
            right: 180,
            width: 180,
            height: 120,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (this.getAttribute("aria-label") === "More actions") {
          return {
            top: 740,
            bottom: 780,
            left: 980,
            right: 1020,
            width: 40,
            height: 40,
            x: 980,
            y: 740,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
    );

    render(<Menu label="More actions" items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    const menu = screen.getByRole("menu");
    // Viewport is 1024x768 in jsdom: flipped above the trigger and clamped in.
    expect(menu).toHaveStyle({ top: "614px", left: "836px" });
  });
});

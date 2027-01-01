import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl, type SegmentedControlOption } from "./segmented-control";

type OptionValue = "first" | "second" | "third";

const OPTIONS = [
  { value: "first" as const, label: "First" },
  { value: "second" as const, label: "Second" },
  { value: "third" as const, label: "Third", disabled: true },
];

const THREE_ENABLED_OPTIONS = [
  { value: "first" as const, label: "First" },
  { value: "second" as const, label: "Second", disabled: true },
  { value: "third" as const, label: "Third" },
];

function ControlledControl({
  options = OPTIONS,
  initial = "first" as OptionValue,
}: {
  options?: SegmentedControlOption<OptionValue>[];
  initial?: OptionValue;
}) {
  const [value, setValue] = useState<OptionValue>(initial);
  return (
    <SegmentedControl
      label="Choice"
      value={value}
      onValueChange={setValue}
      options={options}
    />
  );
}

describe("SegmentedControl", () => {
  afterEach(() => cleanup());

  it("renders a labelled radiogroup with checked state, roving tabIndex, and selectable radios", () => {
    render(<ControlledControl />);

    const group = screen.getByRole("radiogroup", { name: "Choice" });
    expect(group).toBeInTheDocument();

    const first = screen.getByRole("radio", { name: "First" });
    const second = screen.getByRole("radio", { name: "Second" });
    expect(first).toHaveAttribute("aria-checked", "true");
    expect(second).toHaveAttribute("aria-checked", "false");
    expect(first).toHaveAttribute("tabindex", "0");
    expect(second).toHaveAttribute("tabindex", "-1");

    fireEvent.click(second);
    expect(second).toHaveAttribute("aria-checked", "true");
    expect(first).toHaveAttribute("aria-checked", "false");
    expect(second).toHaveAttribute("tabindex", "0");
    expect(first).toHaveAttribute("tabindex", "-1");
  });

  it("supports arrow-key, Home, and End navigation skipping disabled options", () => {
    render(<ControlledControl options={THREE_ENABLED_OPTIONS} />);

    const first = screen.getByRole("radio", { name: "First" });
    const third = screen.getByRole("radio", { name: "Third" });

    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(third).toHaveFocus();

    fireEvent.keyDown(third, { key: "ArrowDown" });
    expect(first).toHaveAttribute("aria-checked", "true");
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(third).toHaveFocus();

    fireEvent.keyDown(third, { key: "Home" });
    expect(first).toHaveAttribute("aria-checked", "true");
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: "End" });
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(third).toHaveFocus();

    fireEvent.keyDown(third, { key: "ArrowUp" });
    expect(first).toHaveAttribute("aria-checked", "true");
    expect(first).toHaveFocus();
  });

  it("keeps disabled options disabled and non-selectable", () => {
    const onValueChange = vi.fn();
    render(
      <SegmentedControl
        label="Choice"
        value="first"
        onValueChange={onValueChange}
        options={OPTIONS}
      />
    );

    const third = screen.getByRole("radio", { name: "Third" });
    expect(third).toBeDisabled();
    fireEvent.click(third);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("disables every option when the control is disabled", () => {
    const onValueChange = vi.fn();
    render(
      <SegmentedControl
        label="Choice"
        value="first"
        onValueChange={onValueChange}
        options={OPTIONS}
        disabled
      />
    );

    expect(screen.getByRole("radiogroup", { name: "Choice" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    for (const name of ["First", "Second", "Third"]) {
      expect(screen.getByRole("radio", { name })).toBeDisabled();
    }
    fireEvent.click(screen.getByRole("radio", { name: "Second" }));
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

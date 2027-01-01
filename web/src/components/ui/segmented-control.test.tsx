import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control";

type OptionValue = "first" | "second" | "third";

const OPTIONS = [
  { value: "first" as const, label: "First" },
  { value: "second" as const, label: "Second" },
  { value: "third" as const, label: "Third", disabled: true },
];

function ControlledControl() {
  const [value, setValue] = useState<OptionValue>("first");
  return (
    <SegmentedControl
      label="Choice"
      value={value}
      onValueChange={setValue}
      options={OPTIONS}
    />
  );
}

describe("SegmentedControl", () => {
  afterEach(() => cleanup());

  it("renders a labelled group with pressed state and selectable buttons", () => {
    render(<ControlledControl />);

    const group = screen.getByRole("group", { name: "Choice" });
    expect(group).toBeInTheDocument();

    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    expect(first).toHaveAttribute("aria-pressed", "true");
    expect(second).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(second);
    expect(second).toHaveAttribute("aria-pressed", "true");
    expect(first).toHaveAttribute("aria-pressed", "false");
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

    const third = screen.getByRole("button", { name: "Third" });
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

    for (const name of ["First", "Second", "Third"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

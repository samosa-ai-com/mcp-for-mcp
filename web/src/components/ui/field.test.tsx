import { createRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Checkbox, Input, Label, Select, Textarea } from "./field";

describe("field controls", () => {
  afterEach(() => cleanup());

  it("passes refs and native props through Input, Select and Textarea", () => {
    const inputRef = createRef<HTMLInputElement>();
    const selectRef = createRef<HTMLSelectElement>();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const onKeyDown = vi.fn();

    render(
      <>
        <Input
          ref={inputRef}
          name="endpoint"
          list="endpoints"
          aria-label="Endpoint"
          placeholder="http://127.0.0.1:8765"
          onKeyDown={onKeyDown}
        />
        <Select ref={selectRef} name="transport" aria-label="Transport">
          <option value="stdio">stdio</option>
        </Select>
        <Textarea ref={textareaRef} name="config" aria-label="Config" rows={4} />
      </>
    );

    const input = screen.getByLabelText("Endpoint");
    expect(input).toBe(inputRef.current);
    expect(input).toHaveAttribute("name", "endpoint");
    expect(input).toHaveAttribute("list", "endpoints");
    expect(input).toHaveAttribute("placeholder", "http://127.0.0.1:8765");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    const select = screen.getByRole("combobox", { name: "Transport" });
    expect(select).toBe(selectRef.current);
    expect(select).toHaveAttribute("name", "transport");

    const textarea = screen.getByRole("textbox", { name: "Config" });
    expect(textarea).toBe(textareaRef.current);
    expect(textarea).toHaveAttribute("rows", "4");
    expect(textarea).toHaveAttribute("name", "config");
  });

  it("applies controlSize and mono variants", () => {
    render(
      <>
        <Input aria-label="Default input" />
        <Input aria-label="Small input" controlSize="sm" />
        <Input aria-label="Mono input" mono />
        <Textarea aria-label="Default textarea" />
        <Textarea aria-label="Mono textarea" mono />
        <Select aria-label="Default select" />
        <Select aria-label="Small select" controlSize="sm" />
      </>
    );

    expect(screen.getByLabelText("Default input")).toHaveClass(
      "h-10",
      "sm:h-9",
      "px-3",
      "text-sm"
    );
    expect(screen.getByLabelText("Small input")).toHaveClass(
      "h-10",
      "sm:h-8",
      "px-2.5",
      "text-xs"
    );
    expect(screen.getByLabelText("Mono input")).toHaveClass(
      "font-mono",
      "text-xs"
    );
    expect(screen.getByLabelText("Default textarea")).toHaveClass(
      "min-h-[120px]",
      "py-2",
      "resize-y"
    );
    expect(screen.getByLabelText("Mono textarea")).toHaveClass(
      "font-mono",
      "text-xs"
    );
    expect(screen.getByLabelText("Default select")).toHaveClass(
      "h-10",
      "sm:h-9"
    );
    expect(screen.getByLabelText("Small select")).toHaveClass("sm:h-8");
  });

  it("associates a Label with its control by htmlFor", () => {
    render(
      <>
        <Label htmlFor="server-slug">Server slug</Label>
        <Input id="server-slug" />
      </>
    );

    const input = screen.getByLabelText("Server slug");
    expect(input).toHaveAttribute("id", "server-slug");
  });

  it("toggles a Checkbox natively", () => {
    function Harness() {
      const [checked, setChecked] = useState(false);
      return (
        <Label className="flex items-center gap-2">
          <Checkbox
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
          />
          <span>Enabled</span>
        </Label>
      );
    }

    render(<Harness />);
    const checkbox = screen.getByRole("checkbox", { name: "Enabled" });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveClass("accent-primary-action");

    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
  });
});

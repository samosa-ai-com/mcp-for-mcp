import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastViewport, pushToast } from "./toast";

describe("ToastViewport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("always renders the aria-live region even with no toasts", () => {
    const { container } = render(<ToastViewport />);
    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives destructive toasts a longer duration than default toasts", () => {
    render(<ToastViewport />);

    act(() => {
      pushToast("Saved changes");
      pushToast("Failed to save", "destructive");
    });

    expect(screen.getByRole("status")).toHaveTextContent("Saved changes");
    expect(screen.getByRole("alert")).toHaveTextContent("Failed to save");

    act(() => {
      vi.advanceTimersByTime(2600);
    });
    expect(screen.queryByText("Saved changes")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Failed to save");

    act(() => {
      vi.advanceTimersByTime(3400);
    });
    expect(screen.queryByText("Failed to save")).toBeNull();
  });

  it("dismisses immediately via the dismiss button", () => {
    render(<ToastViewport />);

    act(() => {
      pushToast("Dismiss me");
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss notification" })
    );
    expect(screen.queryByText("Dismiss me")).toBeNull();
  });

  it("pauses auto-dismiss while hovered or focused and resumes afterward", () => {
    render(<ToastViewport />);

    act(() => {
      pushToast("Hold on");
    });

    const toast = screen.getByRole("status");
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Hold on")).toBeInTheDocument();

    const dismissBtn = screen.getByRole("button", {
      name: "Dismiss notification",
    });
    fireEvent.focus(dismissBtn);
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText("Hold on")).toBeInTheDocument();

    fireEvent.blur(dismissBtn, { relatedTarget: null });
    act(() => {
      vi.advanceTimersByTime(1599);
    });
    expect(screen.getByText("Hold on")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(screen.queryByText("Hold on")).toBeNull();
  });

  it("clears pending timers on unmount", () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const { unmount } = render(<ToastViewport />);

    act(() => {
      pushToast("Cleanup toast");
    });

    unmount();
    expect(clearSpy).toHaveBeenCalled();
    expect(() => {
      act(() => {
        vi.runAllTimers();
      });
    }).not.toThrow();
  });
});

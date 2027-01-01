"""Small helpers for the human-readable output of the CLI commands."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
from typing import TextIO

from mcp_for_mcp.cli.onboard import scrub_secrets

Prompt = Callable[[str], str]


def plural(count: int, noun: str, plural_noun: str | None = None) -> str:
    return f"{count} {noun}" if count == 1 else f"{count} {plural_noun or noun + 's'}"


def join_names(names: Sequence[str]) -> str:
    items = list(names)
    return items[0] if len(items) == 1 else f"{', '.join(items[:-1])} and {items[-1]}"


def write_line(out: TextIO, text: str = "", secrets: Iterable[str | None] = ()) -> None:
    """Write one line without secrets, using plain ASCII where the terminal needs it."""
    line = scrub_secrets(text, secrets)
    encoding = getattr(out, "encoding", None) or "utf-8"
    try:
        line.encode(encoding)
    except (UnicodeEncodeError, LookupError):
        for symbol, plain in (("✓", "OK:"), ("✗", "FAILED:"), ("…", "...")):
            line = line.replace(symbol, plain)
        line = line.encode("ascii", "replace").decode("ascii")
    out.write(line + "\n")
    out.flush()


def confirm(prompt: Prompt | None, question: str, *, default: bool = True) -> bool:
    """Ask a yes/no question; without a prompt (``--yes``) the answer is yes."""
    if prompt is None:
        return True
    try:
        answer = prompt(f"{question} {'[Y/n]' if default else '[y/N]'} ").strip().lower()
    except EOFError:
        return False
    return default if not answer else answer in ("y", "yes")


__all__ = ["Prompt", "confirm", "join_names", "plural", "write_line"]

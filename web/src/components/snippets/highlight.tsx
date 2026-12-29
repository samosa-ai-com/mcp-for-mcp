import type { ReactNode } from "react";

export type SnippetLanguage = "json" | "bash" | "toml";

function highlightJsonLine(line: string, lineIdx: number): ReactNode {
  const parts: ReactNode[] = [];
  const tokenRegex =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }

    const [full, strLit, colon, boolLit, numLit] = match;
    if (strLit !== undefined) {
      if (colon) {
        parts.push(
          <span
            key={`${lineIdx}-${keyIdx++}`}
            className="text-sky-600 dark:text-sky-400"
          >
            {strLit}
          </span>
        );
        parts.push(colon);
      } else {
        const isPlaceholder = strLit.includes("<YOUR_MFM_TOKEN>");
        parts.push(
          <span
            key={`${lineIdx}-${keyIdx++}`}
            className={
              isPlaceholder
                ? "text-amber-600 dark:text-amber-300"
                : "text-emerald-600 dark:text-emerald-400"
            }
          >
            {strLit}
          </span>
        );
      }
    } else if (boolLit !== undefined) {
      parts.push(
        <span
          key={`${lineIdx}-${keyIdx++}`}
          className="text-violet-600 dark:text-violet-400"
        >
          {boolLit}
        </span>
      );
    } else if (numLit !== undefined) {
      parts.push(
        <span
          key={`${lineIdx}-${keyIdx++}`}
          className="text-amber-600 dark:text-amber-400"
        >
          {numLit}
        </span>
      );
    } else {
      parts.push(full);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }

  return parts.length > 0 ? parts : line;
}

function highlightTomlLine(line: string, lineIdx: number): ReactNode {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) {
    return (
      <span key={`${lineIdx}-c`} className="text-muted-foreground italic">
        {line}
      </span>
    );
  }
  if (trimmed.startsWith("[")) {
    return (
      <span
        key={`${lineIdx}-h`}
        className="font-semibold text-violet-600 dark:text-violet-400"
      >
        {line}
      </span>
    );
  }

  const eqIdx = line.indexOf("=");
  if (eqIdx > 0) {
    const lhs = line.slice(0, eqIdx);
    const rhs = line.slice(eqIdx + 1);
    return (
      <>
        <span className="text-sky-600 dark:text-sky-400">{lhs}</span>
        <span>=</span>
        <span className="text-emerald-600 dark:text-emerald-400">{rhs}</span>
      </>
    );
  }

  return line;
}

function highlightBashLine(line: string, lineIdx: number): ReactNode {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) {
    return (
      <span key={`${lineIdx}-c`} className="text-muted-foreground italic">
        {line}
      </span>
    );
  }

  const parts: ReactNode[] = [];
  const tokenRegex =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\s--?[a-zA-Z0-9_-]+)|(\b(?:curl|claude)\b)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push(line.slice(lastIndex, match.index));
    }

    const [full, quoted, flag, cmd] = match;
    if (quoted !== undefined) {
      const isPlaceholder = quoted.includes("<YOUR_MFM_TOKEN>");
      parts.push(
        <span
          key={`${lineIdx}-${keyIdx++}`}
          className={
            isPlaceholder
              ? "text-amber-600 dark:text-amber-300"
              : "text-emerald-600 dark:text-emerald-400"
          }
        >
          {quoted}
        </span>
      );
    } else if (flag !== undefined) {
      parts.push(
        <span
          key={`${lineIdx}-${keyIdx++}`}
          className="text-sky-600 dark:text-sky-400"
        >
          {flag}
        </span>
      );
    } else if (cmd !== undefined) {
      parts.push(
        <span
          key={`${lineIdx}-${keyIdx++}`}
          className="font-semibold text-violet-600 dark:text-violet-400"
        >
          {cmd}
        </span>
      );
    } else {
      parts.push(full);
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    parts.push(line.slice(lastIndex));
  }

  return parts.length > 0 ? parts : line;
}

export interface CodeBlockProps {
  content: string;
  language: SnippetLanguage;
  "aria-label"?: string;
}

export function CodeBlock({
  content,
  language,
  "aria-label": ariaLabel,
}: CodeBlockProps) {
  const lines = content.split("\n");

  return (
    <pre
      aria-label={ariaLabel}
      className="overflow-x-auto rounded-lg border border-border bg-muted/60 p-4 font-mono text-xs leading-relaxed text-foreground dark:bg-muted/40"
    >
      <code>
        {lines.map((line, idx) => (
          <span key={idx} className="block">
            {language === "json"
              ? highlightJsonLine(line, idx)
              : language === "toml"
                ? highlightTomlLine(line, idx)
                : highlightBashLine(line, idx)}
            {idx < lines.length - 1 ? "" : null}
          </span>
        ))}
      </code>
    </pre>
  );
}

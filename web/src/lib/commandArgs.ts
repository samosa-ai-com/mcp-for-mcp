/**
 * Shell-like command-line argument tokenizer/formatter shared between the
 * Setup Wizard and Server Form Drawer.
 *
 * Handles single quotes, double quotes (where backslash only escapes `"`, `\`,
 * or newline so Windows paths like `"C:\Program Files\Tool"` stay intact), and
 * backslash escapes outside quotes. Empty or whitespace-only input returns `[]`.
 */
export function tokenizeCommandLine(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "\n") {
          if (next !== "\n") {
            current += next;
          }
          i += 1;
          hasToken = true;
          continue;
        }
        current += ch;
        hasToken = true;
        continue;
      }

      if (ch === '"') {
        inDouble = false;
        hasToken = true;
        continue;
      }

      current += ch;
      hasToken = true;
      continue;
    }

    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }

    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (escaped) {
    current += "\\";
  }

  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

export function splitCommandLine(input: string): {
  command: string;
  args: string[];
} {
  const tokens = tokenizeCommandLine(input.trim());
  if (tokens.length === 0) {
    return { command: "", args: [] };
  }
  return {
    command: tokens[0],
    args: tokens.slice(1),
  };
}

/**
 * Format argv tokens into a single string that round-trips through
 * `tokenizeCommandLine`, quoting tokens containing whitespace or shell quotes.
 */
export function formatCommandArgs(args: string[]): string {
  return args
    .map((arg) => {
      if (arg === "") return '""';
      if (/[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

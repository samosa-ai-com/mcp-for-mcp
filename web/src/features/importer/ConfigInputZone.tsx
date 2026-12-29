import { useRef, useState, type DragEvent, type ChangeEvent } from "react";
import {
  AlertCircle,
  FileCode2,
  Loader2,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { ImportFormat } from "./types";
import { detectFormatHint } from "./utils";

interface ConfigInputZoneProps {
  content: string;
  format: ImportFormat;
  droppedFileName: string | null;
  isParsing: boolean;
  parseError: { code: string; message: string } | null;
  onContentChange: (next: string, fileName?: string | null) => void;
  onFormatChange: (next: ImportFormat) => void;
  onParse: () => void;
  onClear: () => void;
}

export function ConfigInputZone({
  content,
  format,
  droppedFileName,
  isParsing,
  parseError,
  onContentChange,
  onFormatChange,
  onParse,
  onClear,
}: ConfigInputZoneProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [fileReadError, setFileReadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hint = detectFormatHint(content);

  async function readDroppedFile(file: File) {
    setFileReadError(null);
    try {
      const text = await file.text();
      onContentChange(text, file.name);
    } catch {
      setFileReadError(`Could not read "${file.name}" as UTF-8 text.`);
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragOver) setIsDragOver(true);
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      await readDroppedFile(file);
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) {
      await readDroppedFile(file);
    }
    e.target.value = "";
  }

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-primary" />
            <CardTitle>Paste or Drop Config</CardTitle>
          </div>
          <CardDescription>
            Supports Claude Desktop, Cursor, VS Code (<code>mcpServers</code>{" "}
            JSON), OpenCode JSON, and Codex TOML. Files are read client-side
            only.
          </CardDescription>
        </div>

        <div className="flex items-center gap-2">
          <label
            htmlFor="importer-format-select"
            className="text-xs font-medium text-muted-foreground"
          >
            Format
          </label>
          <select
            id="importer-format-select"
            aria-label="Config format"
            value={format}
            onChange={(e) => onFormatChange(e.target.value as ImportFormat)}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="auto">Auto-detect</option>
            <option value="mcp_servers_json">MCP Servers JSON</option>
            <option value="opencode_json">OpenCode JSON</option>
            <option value="codex_toml">Codex TOML</option>
          </select>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        <div
          data-testid="importer-drop-zone"
          data-drag-over={isDragOver ? "true" : "false"}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            "rounded-lg border-2 border-dashed p-3 transition-colors",
            isDragOver
              ? "border-primary bg-accent/60"
              : "border-border bg-muted/20"
          )}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Upload className="h-3.5 w-3.5" />
              <span>
                {isDragOver
                  ? "Drop config file to load client-side…"
                  : "Drag & drop a .json / .toml file here, or paste config below"}
              </span>
              {droppedFileName && (
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {droppedFileName}
                </Badge>
              )}
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.toml,.txt,application/json,text/plain"
                className="hidden"
                aria-label="Choose config file"
                onChange={handleFileSelect}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => fileInputRef.current?.click()}
              >
                Choose File
              </Button>
            </div>
          </div>

          <textarea
            aria-label="Config content"
            value={content}
            onChange={(e) => onContentChange(e.target.value, null)}
            rows={7}
            spellCheck={false}
            placeholder={`{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"],\n      "env": { "GITHUB_TOKEN": "ghp_..." }\n    }\n  }\n}`}
            className="w-full resize-y rounded-md border border-input bg-background p-3 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-2 focus:ring-ring"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              <span data-testid="format-auto-detect-hint">{hint.label}</span>
            </div>

            <div className="flex items-center gap-2">
              {content.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={onClear}
                  disabled={isParsing}
                >
                  <X className="h-3.5 w-3.5" />
                  Clear
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                onClick={onParse}
                disabled={isParsing || content.trim().length === 0}
              >
                {isParsing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Parsing…
                  </>
                ) : (
                  "Parse Config"
                )}
              </Button>
            </div>
          </div>
        </div>

        {(fileReadError || parseError) && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-0.5">
              {fileReadError && <p>{fileReadError}</p>}
              {parseError && (
                <p>
                  <span className="font-mono text-xs font-semibold uppercase">
                    {parseError.code}
                  </span>
                  {": "}
                  <span>{parseError.message}</span>
                </p>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

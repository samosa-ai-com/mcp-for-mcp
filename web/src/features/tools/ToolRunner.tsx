import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertCircle, Clock, Code2, Play } from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  ToolCatalogItemDTO,
  ToolInvokeRequestDTO,
  ToolInvokeResponseDTO,
} from "./types";
import {
  argumentsToFormState,
  buildInitialFormState,
  formStateToArguments,
  parseSchemaFields,
  tryFormatJsonText,
  type FormFieldState,
} from "./utils";

interface ToolRunnerProps {
  tool: ToolCatalogItemDTO;
  previewAgentId: string | null;
}

export function ToolRunner({ tool, previewAgentId }: ToolRunnerProps) {
  const fields = useMemo(
    () => parseSchemaFields(tool.input_schema),
    [tool.input_schema]
  );

  const [mode, setMode] = useState<"form" | "raw">(
    fields.length > 0 ? "form" : "raw"
  );
  const [formState, setFormState] = useState<FormFieldState>(() =>
    buildInitialFormState(fields)
  );
  const [rawJson, setRawJson] = useState<string>("{}");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [simulateAsAgent, setSimulateAsAgent] = useState<boolean>(false);
  const [invokeResult, setInvokeResult] =
    useState<ToolInvokeResponseDTO | null>(null);
  const [invokeError, setInvokeError] = useState<ApiClientError | null>(null);

  // Reset runner state when switching to another tool
  useEffect(() => {
    const nextFields = parseSchemaFields(tool.input_schema);
    const initial = buildInitialFormState(nextFields);
    setFormState(initial);
    const converted = formStateToArguments(nextFields, initial);
    setRawJson(
      converted.ok ? JSON.stringify(converted.args, null, 2) : "{}"
    );
    setMode(nextFields.length > 0 ? "form" : "raw");
    setValidationError(null);
    setInvokeResult(null);
    setInvokeError(null);
  }, [tool.exposed_name, tool.input_schema]);

  const invokeMutation = useMutation({
    mutationFn: (payload: ToolInvokeRequestDTO) =>
      api.post<ToolInvokeResponseDTO>("/api/v1/tools/invoke", payload),
    onSuccess: (data) => {
      setInvokeError(null);
      setInvokeResult(data);
    },
    onError: (err) => {
      setInvokeResult(null);
      if (err instanceof ApiClientError) {
        setInvokeError(err);
      } else {
        setInvokeError(
          new ApiClientError(
            500,
            "UNKNOWN_ERROR",
            err instanceof Error ? err.message : "Invocation failed"
          )
        );
      }
    },
  });

  function handleToggleMode(nextMode: "form" | "raw") {
    if (nextMode === mode) return;
    setValidationError(null);

    if (nextMode === "raw") {
      const converted = formStateToArguments(fields, formState);
      if (converted.ok) {
        setRawJson(JSON.stringify(converted.args, null, 2));
      }
      setMode("raw");
    } else {
      try {
        const parsed = JSON.parse(rawJson || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setValidationError("Raw JSON must be a JSON object.");
          return;
        }
        setFormState(
          argumentsToFormState(fields, parsed as Record<string, unknown>)
        );
        setMode("form");
      } catch {
        setValidationError("Fix invalid JSON before switching to Form mode.");
      }
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setValidationError(null);

    let args: Record<string, unknown> = {};
    if (mode === "form") {
      const converted = formStateToArguments(fields, formState);
      if (!converted.ok) {
        setValidationError(converted.error);
        return;
      }
      args = converted.args;
    } else {
      try {
        const parsed = JSON.parse(rawJson || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setValidationError("Arguments must be a JSON object.");
          return;
        }
        args = parsed as Record<string, unknown>;
      } catch {
        setValidationError("Invalid JSON in arguments payload.");
        return;
      }
    }

    invokeMutation.mutate({
      exposed_name: tool.exposed_name,
      arguments: args,
      simulate_agent_id:
        previewAgentId && simulateAsAgent ? previewAgentId : null,
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Try It Runner
          </h3>
          <Badge variant="outline" className="font-mono text-xs">
            admin-playground
          </Badge>
        </div>

        <div
          role="group"
          aria-label="Input mode"
          className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
        >
          <button
            type="button"
            onClick={() => handleToggleMode("form")}
            className={cn(
              "rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
              mode === "form"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            Form
          </button>
          <button
            type="button"
            onClick={() => handleToggleMode("raw")}
            className={cn(
              "inline-flex items-center gap-1 rounded-sm px-2.5 py-1 text-xs font-medium transition-colors",
              mode === "raw"
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Code2 className="h-3 w-3" />
            Raw JSON
          </button>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        {mode === "form" ? (
          fields.length === 0 ? (
            <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
              This tool takes no input parameters.
            </p>
          ) : (
            <div className="space-y-3">
              {fields.map((field) => {
                const inputId = `tool-arg-${field.name}`;
                const val = formState[field.name];

                return (
                  <div key={field.name} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={inputId}
                        className="font-mono text-xs font-medium text-foreground"
                      >
                        {field.name}
                        {field.required && (
                          <span className="ml-0.5 text-status-failed">*</span>
                        )}
                      </label>
                      <span className="font-mono text-xs text-muted-foreground">
                        {field.kind}
                      </span>
                    </div>

                    {field.kind === "boolean" ? (
                      <label
                        htmlFor={inputId}
                        className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs"
                      >
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={Boolean(val)}
                          onChange={(e) =>
                            setFormState((prev) => ({
                              ...prev,
                              [field.name]: e.target.checked,
                            }))
                          }
                          className="h-4 w-4 rounded-sm border-border"
                        />
                        <span className="text-foreground">
                          {val ? "true" : "false"}
                        </span>
                      </label>
                    ) : field.kind === "enum" ? (
                      <select
                        id={inputId}
                        value={typeof val === "string" ? val : ""}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            [field.name]: e.target.value,
                          }))
                        }
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {!field.required && (
                          <option value="">(optional)</option>
                        )}
                        {field.enumValues?.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : field.kind === "json" ? (
                      <textarea
                        id={inputId}
                        rows={3}
                        value={typeof val === "string" ? val : ""}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            [field.name]: e.target.value,
                          }))
                        }
                        placeholder='{"key": "value"}'
                        className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                      />
                    ) : (
                      <input
                        id={inputId}
                        type={
                          field.kind === "number" || field.kind === "integer"
                            ? "number"
                            : "text"
                        }
                        step={field.kind === "integer" ? "1" : "any"}
                        value={typeof val === "string" ? val : ""}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            [field.name]: e.target.value,
                          }))
                        }
                        placeholder={
                          field.defaultValue !== undefined
                            ? String(field.defaultValue)
                            : undefined
                        }
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    )}

                    {field.description && (
                      <p className="text-xs text-muted-foreground">
                        {field.description}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="space-y-1.5">
            <label
              htmlFor="raw-json-args"
              className="block font-mono text-xs font-medium text-foreground"
            >
              Arguments (JSON)
            </label>
            <textarea
              id="raw-json-args"
              rows={6}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        )}

        {previewAgentId && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={simulateAsAgent}
              onChange={(e) => setSimulateAsAgent(e.target.checked)}
              className="h-3.5 w-3.5 rounded-sm border-border"
            />
            <span>Simulate policy check as previewed agent</span>
          </label>
        )}

        {validationError && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-status-failed/40 bg-status-failed/10 px-3 py-2 text-xs text-status-failed"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{validationError}</span>
          </div>
        )}

        <Button
          type="submit"
          size="sm"
          disabled={invokeMutation.isPending}
          className="w-full sm:w-auto"
        >
          <Play className="h-3.5 w-3.5" />
          {invokeMutation.isPending ? "Running…" : "Run Tool"}
        </Button>
      </form>

      {invokeError && (
        <div
          role="alert"
          className="space-y-1.5 rounded-md border border-status-failed/40 bg-status-failed/10 p-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono font-semibold text-status-failed">
              {invokeError.code}
            </span>
            <Badge variant="failed">HTTP {invokeError.status}</Badge>
          </div>
          <p className="text-foreground">{invokeError.message}</p>
          {Object.keys(invokeError.details).length > 0 && (
            <pre className="overflow-x-auto rounded-sm bg-background/80 p-2 font-mono text-xs text-muted-foreground">
              {JSON.stringify(invokeError.details, null, 2)}
            </pre>
          )}
        </div>
      )}

      {invokeResult && (
        <div className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge
                variant={
                  invokeResult.status === "ok" && !invokeResult.is_error
                    ? "healthy"
                    : invokeResult.status === "timeout"
                      ? "degraded"
                      : "failed"
                }
              >
                {invokeResult.is_error && invokeResult.status === "ok"
                  ? "tool error"
                  : invokeResult.status}
              </Badge>
              <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
                <Clock className="h-3 w-3" />
                {invokeResult.duration_ms} ms
              </span>
            </div>
            <span className="font-mono text-xs text-muted-foreground">
              audit #{invokeResult.audit_id}
            </span>
          </div>

          {invokeResult.error_message && (
            <div className="rounded-sm border border-status-failed/30 bg-status-failed/10 px-2.5 py-2 font-mono text-xs text-status-failed">
              {invokeResult.error_code ? `[${invokeResult.error_code}] ` : ""}
              {invokeResult.error_message}
            </div>
          )}

          {invokeResult.structured_content && (
            <div className="space-y-1">
              <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Structured Content
              </span>
              <pre className="max-h-60 overflow-auto rounded-sm border border-border bg-background p-2.5 font-mono text-xs text-foreground">
                {JSON.stringify(invokeResult.structured_content, null, 2)}
              </pre>
            </div>
          )}

          {invokeResult.content && invokeResult.content.length > 0 && (
            <div className="space-y-1">
              <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Output Content
              </span>
              <div className="space-y-1.5">
                {invokeResult.content.map((block, idx) => {
                  const text =
                    block.type === "text" && typeof block.text === "string"
                      ? tryFormatJsonText(block.text)
                      : JSON.stringify(block, null, 2);
                  return (
                    <pre
                      key={idx}
                      className="max-h-60 overflow-auto rounded-sm border border-border bg-background p-2.5 font-mono text-xs text-foreground"
                    >
                      {text}
                    </pre>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

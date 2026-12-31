import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertCircle, Clock, Code2, Play } from "lucide-react";
import { api, ApiClientError } from "@/lib/api";
import { formatDurationMs } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Checkbox, Input, Label, Select, Textarea } from "@/components/ui/field";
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
        setValidationError("Fix invalid JSON before switching to form mode.");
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

  const simulatedAsAgent = Boolean(previewAgentId && simulateAsAgent);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Try it
          </h3>
          <Badge variant="outline" className="text-xs">
            {simulatedAsAgent
              ? "Runs as the previewed agent"
              : "Runs as you, not as an agent"}
          </Badge>
        </div>

        <SegmentedControl
          label="Input mode"
          value={mode}
          onValueChange={handleToggleMode}
          options={[
            { value: "form", label: "Form" },
            { value: "raw", label: "Raw JSON", icon: Code2 },
          ]}
        />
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
                      <Label htmlFor={inputId} className="font-mono">
                        {field.name}
                        {field.required && (
                          <span className="ml-0.5 text-status-failed">*</span>
                        )}
                      </Label>
                      <span className="font-mono text-xs text-muted-foreground">
                        {field.kind}
                      </span>
                    </div>

                    {field.kind === "boolean" ? (
                      <div className="flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2">
                        <Checkbox
                          id={inputId}
                          checked={Boolean(val)}
                          onChange={(e) =>
                            setFormState((prev) => ({
                              ...prev,
                              [field.name]: e.target.checked,
                            }))
                          }
                        />
                        <Label htmlFor={inputId} className="cursor-pointer">
                          {val ? "true" : "false"}
                        </Label>
                      </div>
                    ) : field.kind === "enum" ? (
                      <Select
                        id={inputId}
                        value={typeof val === "string" ? val : ""}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            [field.name]: e.target.value,
                          }))
                        }
                      >
                        {!field.required && (
                          <option value="">(optional)</option>
                        )}
                        {field.enumValues?.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </Select>
                    ) : field.kind === "json" ? (
                      <Textarea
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
                        mono
                      />
                    ) : (
                      <Input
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
            <Label htmlFor="raw-json-args" className="block font-mono">
              Arguments (JSON)
            </Label>
            <Textarea
              id="raw-json-args"
              rows={6}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              mono
            />
          </div>
        )}

        {previewAgentId && (
          <Label className="flex cursor-pointer items-center gap-2">
            <Checkbox
              checked={simulateAsAgent}
              onChange={(e) => setSimulateAsAgent(e.target.checked)}
            />
            <span>Check access as the previewed agent</span>
          </Label>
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
          {invokeMutation.isPending ? "Running…" : "Run tool"}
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
                {formatDurationMs(invokeResult.duration_ms)}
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
                Structured content
              </span>
              <pre className="max-h-60 overflow-auto rounded-sm border border-border bg-background p-2.5 font-mono text-xs text-foreground">
                {JSON.stringify(invokeResult.structured_content, null, 2)}
              </pre>
            </div>
          )}

          {invokeResult.content && invokeResult.content.length > 0 && (
            <div className="space-y-1">
              <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Output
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

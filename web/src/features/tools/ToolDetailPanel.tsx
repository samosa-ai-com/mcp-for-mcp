import { useState } from "react";
import { AlertTriangle, Lock } from "lucide-react";
import { buildToolPrompt } from "@/lib/agentPrompts";
import { AgentPromptButton } from "@/components/agent/AgentPromptModal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ToolRunner } from "./ToolRunner";
import type { SelectedCatalogItem, ToolCatalogItemDTO } from "./types";
import {
  formatTokens,
  getAnnotationBadges,
  isToolOver64,
  parseSchemaFields,
} from "./utils";

interface ToolDetailPanelProps {
  selected: SelectedCatalogItem | null;
  previewAgentId: string | null;
  previewAgent?: {
    id: string;
    slug?: string;
    display_name?: string;
    machine_display_name?: string;
  } | null;
}

export function ToolDetailPanel({
  selected,
  previewAgentId,
  previewAgent,
}: ToolDetailPanelProps) {
  if (!selected) {
    return (
      <Card className="h-fit">
        <CardContent className="flex min-h-[260px] items-center justify-center p-6 text-center text-sm text-muted-foreground">
          Select a tool, resource, or prompt from the catalog to inspect its
          schema and run it.
        </CardContent>
      </Card>
    );
  }

  if (selected.kind === "tool") {
    const tool = selected.item;
    const over64 = isToolOver64(tool);
    const annotationBadges = getAnnotationBadges(tool.annotations);

    return (
      <Card className="h-fit">
        <CardHeader className="space-y-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <CardTitle className="break-all font-mono text-base">
                {tool.exposed_name}
              </CardTitle>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                  Server:{" "}
                  <span className="font-medium text-foreground">
                    {tool.server_display_name}
                  </span>
                </span>
                <span>·</span>
                <span>
                  Original:{" "}
                  <code className="font-mono text-foreground">
                    {tool.original_name}
                  </code>
                </span>
                <span>·</span>
                <span className="font-mono">
                  {formatTokens(tool.estimated_tokens)} tokens
                </span>
              </div>
            </div>

            <AgentPromptButton
              label="Copy prompt for AI"
              modalTitle={`Prompt for ${tool.exposed_name}`}
              modalDescription="Inspect this tool, choose who can use it, or try it through the gateway API."
              buildPrompt={({ gatewayUrl, adminPat, shell }) =>
                buildToolPrompt({
                  gatewayUrl,
                  adminPat,
                  shell,
                  toolName: tool.exposed_name,
                  originalName: tool.original_name,
                  serverSlug: tool.server_slug,
                  serverId: tool.server_id,
                  description: tool.description,
                  agent: previewAgent
                    ? {
                        id: previewAgent.id,
                        slug: previewAgent.slug,
                        display_name: previewAgent.display_name,
                        machine_display_name: previewAgent.machine_display_name,
                      }
                    : previewAgentId
                      ? { id: previewAgentId }
                      : null,
                })
              }
            />
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {over64 && (
              <Badge variant="degraded">
                <AlertTriangle className="h-3 w-3" />
                Name shortened
              </Badge>
            )}
            {annotationBadges.map((b) => (
              <Badge key={b.key} variant={b.variant}>
                {b.label}
              </Badge>
            ))}
            {tool.preview && (
              <Badge variant={tool.preview.visible ? "healthy" : "outline"}>
                {tool.preview.locked_by_machine_ceiling && (
                  <Lock className="h-3 w-3" />
                )}
                {tool.preview.visible ? "Visible to agent" : "Hidden from agent"}
              </Badge>
            )}
          </div>

          {over64 && (
            <p className="rounded-sm border border-status-degraded/30 bg-status-degraded/10 px-2.5 py-1.5 font-mono text-xs text-status-degraded">
              Full namespaced name ({tool.full_namespaced_name.length} chars):{" "}
              {tool.full_namespaced_name}
            </p>
          )}

          {tool.description && (
            <p className="text-sm text-muted-foreground">{tool.description}</p>
          )}
        </CardHeader>

        <CardContent className="space-y-5 pt-4">
          <ToolInputFields key={tool.exposed_name} tool={tool} />

          <div className="border-t border-border pt-4">
            <ToolRunner tool={tool} previewAgentId={previewAgentId} />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (selected.kind === "resource") {
    const res = selected.item;
    const annotationBadges = getAnnotationBadges(res.annotations);
    return (
      <Card className="h-fit">
        <CardHeader className="space-y-2 border-b border-border pb-4">
          <CardTitle className="break-all font-mono text-base">
            {res.exposed_uri}
          </CardTitle>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Server: {res.server_display_name}</span>
            <span>·</span>
            <span>
              Original:{" "}
              <code className="font-mono text-foreground">
                {res.original_uri}
              </code>
            </span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {res.is_template && <Badge variant="outline">URI template</Badge>}
            {res.mime_type && (
              <Badge variant="secondary">{res.mime_type}</Badge>
            )}
            {annotationBadges.map((b) => (
              <Badge key={b.key} variant={b.variant}>
                {b.label}
              </Badge>
            ))}
          </div>
          {res.description && (
            <p className="text-sm text-muted-foreground">{res.description}</p>
          )}
        </CardHeader>
        <CardContent className="pt-4 text-xs text-muted-foreground">
          <div className="space-y-1">
            <div>
              <span className="font-medium text-foreground">Name:</span>{" "}
              {res.name}
            </div>
            {res.title && (
              <div>
                <span className="font-medium text-foreground">Title:</span>{" "}
                {res.title}
              </div>
            )}
            {res.preview && (
              <div>
                <span className="font-medium text-foreground">
                  Agent visibility:
                </span>{" "}
                {res.preview.visible ? "Visible" : "Hidden"} ({res.preview.reason})
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  const prompt = selected.item;
  return (
    <Card className="h-fit">
      <CardHeader className="space-y-2 border-b border-border pb-4">
        <CardTitle className="break-all font-mono text-base">
          {prompt.exposed_name}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Server: {prompt.server_display_name}</span>
          <span>·</span>
          <span>
            Original:{" "}
            <code className="font-mono text-foreground">
              {prompt.original_name}
            </code>
          </span>
        </div>
        {prompt.description && (
          <p className="text-sm text-muted-foreground">{prompt.description}</p>
        )}
      </CardHeader>
      <CardContent className="space-y-3 pt-4">
        <h3 className="text-sm font-semibold text-foreground">Arguments</h3>
        {!prompt.arguments || prompt.arguments.length === 0 ? (
          <p className="text-xs text-muted-foreground">No arguments defined.</p>
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {prompt.arguments.map((arg) => (
              <div key={arg.name} className="space-y-0.5 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium text-foreground">
                    {arg.name}
                  </span>
                  {arg.required && (
                    <span className="text-xs text-muted-foreground">
                      required
                    </span>
                  )}
                </div>
                {arg.description && (
                  <p className="text-xs text-muted-foreground">
                    {arg.description}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ToolInputFields({ tool }: { tool: ToolCatalogItemDTO }) {
  const [showJson, setShowJson] = useState(false);
  const schemaFields = parseSchemaFields(tool.input_schema);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            Input fields
          </h3>
          <span className="text-xs text-muted-foreground">
            {schemaFields.length}{" "}
            {schemaFields.length === 1 ? "field" : "fields"}
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={showJson}
          onClick={() => setShowJson((prev) => !prev)}
        >
          {showJson ? "Hide JSON" : "Show JSON"}
        </Button>
      </div>

      {showJson ? (
        <pre className="max-h-52 max-w-full overflow-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground">
          {JSON.stringify(tool.input_schema ?? {}, null, 2)}
        </pre>
      ) : schemaFields.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          This tool takes no input fields.
        </p>
      ) : (
        <ul
          data-testid="tool-input-fields"
          className="divide-y divide-border border-t border-border"
        >
          {schemaFields.map((field) => (
            <li key={field.name} className="space-y-1 px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <code className="break-all font-mono text-xs font-medium text-foreground">
                  {field.name}
                </code>
                <span className="font-mono text-xs text-muted-foreground">
                  {field.kind}
                </span>
                {field.required && (
                  <span className="text-xs text-muted-foreground">
                    required
                  </span>
                )}
              </div>
              {field.description && (
                <p className="text-xs text-muted-foreground">
                  {field.description}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

import { AlertTriangle, Eye, EyeOff, Lock, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  AgentVisibilityDTO,
  CapabilityType,
  CatalogTab,
  PromptCatalogItemDTO,
  ResourceCatalogItemDTO,
  SelectedCatalogItem,
  ToolCatalogItemDTO,
} from "./types";
import { formatTokens, getAnnotationBadges, isToolOver64 } from "./utils";

interface CatalogListProps {
  activeTab: CatalogTab;
  tools: ToolCatalogItemDTO[];
  resources: ResourceCatalogItemDTO[];
  prompts: PromptCatalogItemDTO[];
  selected: SelectedCatalogItem | null;
  onSelect: (item: SelectedCatalogItem) => void;
  previewAgentId: string | null;
  onToggleRule: (params: {
    serverId: string;
    capabilityType: CapabilityType;
    targetPattern: string;
    displayName: string;
    nextAllowed: boolean;
  }) => void;
  togglingKey: string | null;
}

interface QuickToggleProps {
  preview: AgentVisibilityDTO | null | undefined;
  itemLabel: string;
  isToggling: boolean;
  onToggle: (nextAllowed: boolean) => void;
}

function QuickToggle({
  preview,
  itemLabel,
  isToggling,
  onToggle,
}: QuickToggleProps) {
  if (!preview) return null;

  if (preview.locked_by_machine_ceiling) {
    return (
      <span
        className="inline-flex items-center gap-1 text-xs text-muted-foreground"
        title={preview.reason || "Blocked by machine limits"}
      >
        <Lock className="h-3 w-3" />
        Blocked
      </span>
    );
  }

  const allowed = preview.agent_allowed;
  return (
    <Button
      type="button"
      size="sm"
      variant={allowed ? "secondary" : "outline"}
      disabled={isToggling}
      aria-label={`${allowed ? "Deny" : "Allow"} ${itemLabel}`}
      aria-pressed={allowed}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(!allowed);
      }}
      className={cn(
        "gap-1.5 px-2.5 text-xs font-medium",
        allowed
          ? "border border-status-healthy/40 bg-status-healthy/10 text-status-healthy hover:bg-status-healthy/20"
          : "border border-border text-muted-foreground hover:text-foreground"
      )}
    >
      {allowed ? (
        <>
          <Eye className="h-3 w-3" />
          Allow
        </>
      ) : (
        <>
          <EyeOff className="h-3 w-3" />
          Deny
        </>
      )}
    </Button>
  );
}

function groupByServer<
  T extends {
    server_id: string;
    server_display_name: string;
    server_slug: string;
  }
>(
  items: T[]
): Array<{
  serverId: string;
  serverDisplayName: string;
  serverSlug: string;
  items: T[];
}> {
  const map = new Map<
    string,
    {
      serverId: string;
      serverDisplayName: string;
      serverSlug: string;
      items: T[];
    }
  >();
  for (const item of items) {
    let group = map.get(item.server_id);
    if (!group) {
      group = {
        serverId: item.server_id,
        serverDisplayName: item.server_display_name,
        serverSlug: item.server_slug,
        items: [],
      };
      map.set(item.server_id, group);
    }
    group.items.push(item);
  }
  return Array.from(map.values());
}

function GroupList<T extends { server_id: string; server_display_name: string; server_slug: string }>({
  items,
  renderRow,
}: {
  items: T[];
  renderRow: (item: T) => React.ReactNode;
}) {
  const groups = groupByServer(items);
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      {groups.map((group) => (
        <section key={group.serverId} className="divide-y divide-border">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3.5 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <h3 className="break-words text-xs font-medium text-muted-foreground">
                {group.serverDisplayName}
              </h3>
              <code className="break-all font-mono text-xs text-muted-foreground">
                {group.serverSlug}
              </code>
            </div>
            <span className="text-xs tabular-nums text-muted-foreground">
              {group.items.length}
            </span>
          </div>
          <div className="divide-y divide-border">
            {group.items.map((item) => renderRow(item))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function CatalogList({
  activeTab,
  tools,
  resources,
  prompts,
  selected,
  onSelect,
  previewAgentId,
  onToggleRule,
  togglingKey,
}: CatalogListProps) {
  if (activeTab === "tools") {
    return (
      <GroupList
        items={tools}
        renderRow={(tool) => {
          const isSelected =
            selected?.kind === "tool" &&
            selected.item.exposed_name === tool.exposed_name;
          const over64 = isToolOver64(tool);
          const annotationBadges = getAnnotationBadges(tool.annotations);
          const key = `tool:${tool.server_id}:${tool.original_name}`;

          return (
            <div
              key={tool.exposed_name}
              role="button"
              tabIndex={0}
              onClick={() => onSelect({ kind: "tool", item: tool })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect({ kind: "tool", item: tool });
                }
              }}
              className={cn(
                "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isSelected && "bg-accent hover:bg-accent",
                tool.preview && !tool.preview.visible && "opacity-65"
              )}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="break-all font-mono text-sm font-medium text-foreground">
                    {tool.exposed_name}
                  </span>
                  {over64 && (
                    <Badge variant="degraded" className="text-xs">
                      <AlertTriangle className="h-3 w-3" />
                      Name shortened
                    </Badge>
                  )}
                  {annotationBadges.map((b) => (
                    <Badge
                      key={b.key}
                      variant={b.variant}
                      className="text-xs"
                    >
                      {b.label}
                    </Badge>
                  ))}
                </div>
                {tool.description ? (
                  <p className="line-clamp-1 text-xs text-muted-foreground">
                    {tool.description}
                  </p>
                ) : (
                  <p className="text-xs italic text-muted-foreground">
                    No description
                  </p>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {formatTokens(tool.estimated_tokens)} tok
                </span>
                {previewAgentId && (
                  <QuickToggle
                    preview={tool.preview}
                    itemLabel={tool.exposed_name}
                    isToggling={togglingKey === key}
                    onToggle={(nextAllowed) =>
                      onToggleRule({
                        serverId: tool.server_id,
                        capabilityType: "tool",
                        targetPattern: tool.original_name,
                        displayName: tool.exposed_name,
                        nextAllowed,
                      })
                    }
                  />
                )}
              </div>
            </div>
          );
        }}
      />
    );
  }

  if (activeTab === "resources") {
    return (
      <GroupList
        items={resources}
        renderRow={(res) => {
          const isSelected =
            selected?.kind === "resource" &&
            selected.item.exposed_uri === res.exposed_uri;
          const key = `resource:${res.server_id}:${res.original_uri}`;

          return (
            <div
              key={res.exposed_uri}
              role="button"
              tabIndex={0}
              onClick={() => onSelect({ kind: "resource", item: res })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect({ kind: "resource", item: res });
                }
              }}
              className={cn(
                "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isSelected && "bg-accent hover:bg-accent",
                res.preview && !res.preview.visible && "opacity-65"
              )}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="break-all font-mono text-sm font-medium text-foreground">
                    {res.exposed_uri}
                  </span>
                  {res.is_template && (
                    <Badge variant="outline" className="text-xs">
                      Template
                    </Badge>
                  )}
                  {res.mime_type && (
                    <Badge variant="secondary" className="text-xs">
                      {res.mime_type}
                    </Badge>
                  )}
                </div>
                <p className="line-clamp-1 text-xs text-muted-foreground">
                  {res.description || res.title || res.name}
                </p>
              </div>

              {previewAgentId && (
                <div className="shrink-0">
                  <QuickToggle
                    preview={res.preview}
                    itemLabel={res.exposed_uri}
                    isToggling={togglingKey === key}
                    onToggle={(nextAllowed) =>
                      onToggleRule({
                        serverId: res.server_id,
                        capabilityType: "resource",
                        targetPattern: res.original_uri,
                        displayName: res.exposed_uri,
                        nextAllowed,
                      })
                    }
                  />
                </div>
              )}
            </div>
          );
        }}
      />
    );
  }

  return (
    <GroupList
      items={prompts}
      renderRow={(prompt) => {
        const isSelected =
          selected?.kind === "prompt" &&
          selected.item.exposed_name === prompt.exposed_name;
        const key = `prompt:${prompt.server_id}:${prompt.original_name}`;

        return (
          <div
            key={prompt.exposed_name}
            role="button"
            tabIndex={0}
            onClick={() => onSelect({ kind: "prompt", item: prompt })}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect({ kind: "prompt", item: prompt });
              }
            }}
            className={cn(
              "flex w-full cursor-pointer items-start justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isSelected && "bg-accent hover:bg-accent",
              prompt.preview && !prompt.preview.visible && "opacity-65"
            )}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="break-all font-mono text-sm font-medium text-foreground">
                  {prompt.exposed_name}
                </span>
                {prompt.arguments && prompt.arguments.length > 0 && (
                  <Badge variant="outline" className="tabular-nums text-xs">
                    {prompt.arguments.length}{" "}
                    {prompt.arguments.length === 1 ? "arg" : "args"}
                  </Badge>
                )}
              </div>
              <p className="line-clamp-1 text-xs text-muted-foreground">
                {prompt.description || prompt.title || "No description"}
              </p>
            </div>

            {previewAgentId && (
              <div className="shrink-0">
                <QuickToggle
                  preview={prompt.preview}
                  itemLabel={prompt.exposed_name}
                  isToggling={togglingKey === key}
                  onToggle={(nextAllowed) =>
                    onToggleRule({
                      serverId: prompt.server_id,
                      capabilityType: "prompt",
                      targetPattern: prompt.original_name,
                      displayName: prompt.exposed_name,
                      nextAllowed,
                    })
                  }
                />
              </div>
            )}
          </div>
        );
      }}
    />
  );
}

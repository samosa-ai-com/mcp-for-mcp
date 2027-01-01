import type {
  AccessRuleDTO,
  AccessRuleInputDTO,
  CapabilityType,
  JsonSchemaProperty,
  ToolCatalogItemDTO,
} from "./types";

export interface AnnotationBadgeSpec {
  key: string;
  label: string;
  variant: "failed" | "healthy" | "degraded" | "secondary" | "outline";
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || Number.isNaN(tokens)) {
    return "—";
  }
  if (tokens >= 1000) {
    const k = (tokens / 1000).toFixed(1).replace(/\.0$/, "");
    return `~${k}k`;
  }
  return `~${tokens}`;
}

export function isToolOver64(tool: ToolCatalogItemDTO): boolean {
  return Boolean(tool.is_aliased || tool.full_namespaced_name.length > 64);
}

export function getAnnotationBadges(
  annotations: Record<string, unknown> | null | undefined
): AnnotationBadgeSpec[] {
  if (!annotations || typeof annotations !== "object") return [];

  const badges: AnnotationBadgeSpec[] = [];
  if (annotations.destructiveHint === true) {
    badges.push({
      key: "destructiveHint",
      label: "Destructive",
      variant: "failed",
    });
  }
  if (annotations.readOnlyHint === true) {
    badges.push({
      key: "readOnlyHint",
      label: "Read-only",
      variant: "healthy",
    });
  }
  if (annotations.idempotentHint === true) {
    badges.push({
      key: "idempotentHint",
      label: "Safe to repeat",
      variant: "secondary",
    });
  }
  if (annotations.openWorldHint === true) {
    badges.push({
      key: "openWorldHint",
      label: "Uses outside services",
      variant: "degraded",
    });
  }

  for (const [key, val] of Object.entries(annotations)) {
    if (
      key === "destructiveHint" ||
      key === "readOnlyHint" ||
      key === "idempotentHint" ||
      key === "openWorldHint"
    ) {
      continue;
    }
    if (val === true) {
      badges.push({ key, label: key, variant: "outline" });
    } else if (typeof val === "string" || typeof val === "number") {
      badges.push({ key, label: `${key}: ${val}`, variant: "outline" });
    }
  }

  return badges;
}

export interface SchemaFieldSpec {
  name: string;
  kind: "string" | "number" | "integer" | "boolean" | "enum" | "json";
  required: boolean;
  description?: string;
  enumValues?: string[];
  defaultValue?: unknown;
}

function resolvePrimaryType(typeField: string | string[] | undefined): string {
  if (Array.isArray(typeField)) {
    const nonNull = typeField.find((t) => t !== "null");
    return nonNull ?? "string";
  }
  return typeField ?? "string";
}

export function parseSchemaFields(
  inputSchema: Record<string, unknown> | undefined
): SchemaFieldSpec[] {
  if (!inputSchema || typeof inputSchema !== "object") return [];
  const rawProps = inputSchema.properties;
  if (!rawProps || typeof rawProps !== "object") return [];

  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : []
  );

  return Object.entries(rawProps as Record<string, JsonSchemaProperty>).map(
    ([name, prop]) => {
      const safeProp = prop && typeof prop === "object" ? prop : {};
      const primaryType = resolvePrimaryType(safeProp.type);

      let kind: SchemaFieldSpec["kind"] = "json";
      let enumValues: string[] | undefined;

      if (Array.isArray(safeProp.enum) && safeProp.enum.length > 0) {
        kind = "enum";
        enumValues = safeProp.enum.map((v) => String(v));
      } else if (primaryType === "boolean") {
        kind = "boolean";
      } else if (primaryType === "integer") {
        kind = "integer";
      } else if (primaryType === "number") {
        kind = "number";
      } else if (primaryType === "string") {
        kind = "string";
      } else {
        kind = "json";
      }

      return {
        name,
        kind,
        required: requiredSet.has(name),
        description:
          typeof safeProp.description === "string"
            ? safeProp.description
            : undefined,
        enumValues,
        defaultValue: safeProp.default,
      };
    }
  );
}

export type FormFieldState = Record<string, string | boolean>;

export function buildInitialFormState(fields: SchemaFieldSpec[]): FormFieldState {
  const state: FormFieldState = {};
  for (const field of fields) {
    if (field.kind === "boolean") {
      state[field.name] =
        typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else if (field.kind === "json") {
      state[field.name] =
        field.defaultValue !== undefined
          ? JSON.stringify(field.defaultValue, null, 2)
          : "";
    } else if (field.defaultValue !== undefined) {
      state[field.name] = String(field.defaultValue);
    } else if (field.kind === "enum" && field.required && field.enumValues?.[0]) {
      state[field.name] = field.enumValues[0];
    } else {
      state[field.name] = "";
    }
  }
  return state;
}

export function formStateToArguments(
  fields: SchemaFieldSpec[],
  state: FormFieldState,
  touchedBooleans?: ReadonlySet<string>
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const args: Record<string, unknown> = {};

  for (const field of fields) {
    const raw = state[field.name];

    if (field.kind === "boolean") {
      if (typeof raw === "boolean") {
        if (raw || field.required || touchedBooleans?.has(field.name)) {
          args[field.name] = raw;
        }
      }
      continue;
    }

    const strVal = typeof raw === "string" ? raw : "";
    const trimmed = strVal.trim();

    if (trimmed === "") {
      if (field.required) {
        return {
          ok: false,
          error: `Field "${field.name}" is required.`,
        };
      }
      continue;
    }

    if (field.kind === "number" || field.kind === "integer") {
      const num = Number(trimmed);
      if (Number.isNaN(num)) {
        return {
          ok: false,
          error: `Field "${field.name}" must be a valid number.`,
        };
      }
      if (field.kind === "integer" && !Number.isInteger(num)) {
        return {
          ok: false,
          error: `Field "${field.name}" must be an integer.`,
        };
      }
      args[field.name] = num;
    } else if (field.kind === "json") {
      try {
        args[field.name] = JSON.parse(trimmed);
      } catch {
        return {
          ok: false,
          error: `Field "${field.name}" contains invalid JSON.`,
        };
      }
    } else {
      args[field.name] = strVal;
    }
  }

  return { ok: true, args };
}

export function argumentsToFormState(
  fields: SchemaFieldSpec[],
  args: Record<string, unknown>
): FormFieldState {
  const state: FormFieldState = {};
  for (const field of fields) {
    const val = args[field.name];
    if (val === undefined) {
      state[field.name] = field.kind === "boolean" ? false : "";
      continue;
    }
    if (field.kind === "boolean") {
      state[field.name] = Boolean(val);
    } else if (field.kind === "json") {
      state[field.name] = JSON.stringify(val, null, 2);
    } else {
      state[field.name] = String(val);
    }
  }
  return state;
}

export function tryFormatJsonText(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

export function buildUpdatedServerRules(
  existingAgentRules: AccessRuleDTO[],
  serverId: string,
  capabilityType: CapabilityType,
  targetPattern: string,
  nextAllowed: boolean
): AccessRuleInputDTO[] {
  const serverRules = existingAgentRules
    .filter(
      (r) =>
        r.server_id === serverId &&
        !(
          r.capability_type === capabilityType &&
          r.target_pattern === targetPattern
        )
    )
    .map<AccessRuleInputDTO>((r) => ({
      server_id: r.server_id,
      capability_type: r.capability_type,
      target_pattern: r.target_pattern,
      effect: r.effect,
    }));

  serverRules.push({
    server_id: serverId,
    capability_type: capabilityType,
    target_pattern: targetPattern,
    effect: nextAllowed ? "allow" : "deny",
  });

  return serverRules;
}

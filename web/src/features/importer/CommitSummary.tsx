import { Link } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  KeyRound,
  Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ImportCommitResponse } from "./types";

interface CommitSummaryProps {
  response: ImportCommitResponse;
}

export function CommitSummary({ response }: CommitSummaryProps) {
  const hasFailures = response.failed_count > 0;
  const secretsCreated = response.secrets_created ?? [];

  return (
    <Card
      data-testid="importer-commit-summary"
      className={
        hasFailures
          ? "border-status-degraded/50 bg-status-degraded/5"
          : "border-status-healthy/50 bg-status-healthy/5"
      }
    >
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          {hasFailures ? (
            <AlertTriangle className="h-5 w-5 text-status-degraded" />
          ) : (
            <CheckCircle2 className="h-5 w-5 text-status-healthy" />
          )}
          <CardTitle>
            {hasFailures
              ? "Import Completed with Partial Failures"
              : "Import Complete"}
          </CardTitle>
        </div>

        <Link to="/servers">
          <Button type="button" size="sm" variant="outline">
            Go to Upstream Servers
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </Link>
      </CardHeader>

      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Badge variant="healthy" className="tabular-nums">{response.imported_count} imported</Badge>
          <Badge variant="outline" className="tabular-nums">{response.skipped_count} skipped</Badge>
          {response.failed_count > 0 && (
            <Badge variant="failed" className="tabular-nums">{response.failed_count} failed</Badge>
          )}
        </div>

        {secretsCreated.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <KeyRound className="h-3.5 w-3.5 text-status-healthy" />
            <span>Promoted to Vault:</span>
            {secretsCreated.map((name) => (
              <code
                key={name}
                className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-foreground"
              >
                {name}
              </code>
            ))}
          </div>
        )}

        {response.imported_count > 0 && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Zap className="h-3.5 w-3.5 text-status-healthy" />
            <span>
              Gateway configuration hot-reloaded — newly imported servers are
              active on the{" "}
              <Link
                to="/servers"
                className="font-medium text-primary underline underline-offset-2"
              >
                Upstream Servers
              </Link>{" "}
              screen.
            </span>
          </p>
        )}
      </CardContent>
    </Card>
  );
}

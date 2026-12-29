import type { ApiSchemas } from "@/lib/api";

type SparklineBucketDTO = ApiSchemas["SparklineBucketDTO"];

export interface SparklineProps {
  buckets: SparklineBucketDTO[];
}

export function Sparkline({ buckets }: SparklineProps) {
  if (!buckets || buckets.length === 0) {
    return (
      <div className="flex h-10 items-center text-xs text-muted-foreground">
        No 24h traffic recorded
      </div>
    );
  }

  const width = 180;
  const height = 36;
  const maxTotal = Math.max(1, ...buckets.map((b) => b.total));
  const step = width / buckets.length;
  const barWidth = Math.max(2, step - 2);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-9 w-full max-w-[180px] overflow-visible"
      role="img"
      aria-label="24-hour tool calls and errors sparkline"
    >
      {buckets.map((bucket, idx) => {
        const x = idx * step;
        const totalHeight =
          bucket.total > 0 ? Math.max(3, (bucket.total / maxTotal) * (height - 4)) : 1.5;
        const totalY = height - totalHeight;
        const errorCount = bucket.errors + bucket.denied;
        const errorHeight =
          errorCount > 0 ? Math.max(2, (errorCount / maxTotal) * (height - 4)) : 0;
        const errorY = height - errorHeight;

        return (
          <g key={bucket.hour_utc || idx}>
            <title>
              {`${bucket.hour_utc}: ${bucket.total} calls, ${bucket.errors} errors, ${bucket.denied} denied`}
            </title>
            <rect
              x={x}
              y={totalY}
              width={barWidth}
              height={totalHeight}
              rx={1}
              className={bucket.total > 0 ? "fill-primary/45" : "fill-muted"}
            />
            {errorHeight > 0 && (
              <rect
                x={x}
                y={errorY}
                width={barWidth}
                height={errorHeight}
                rx={1}
                className="fill-status-failed"
              />
            )}
          </g>
        );
      })}
    </svg>
  );
}

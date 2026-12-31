import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTheme, type ThemePreference } from "@/lib/theme";

const LABELS: Record<ThemePreference, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

function ThemeIcon({ preference }: { preference: ThemePreference }) {
  if (preference === "system") {
    return <Monitor className="h-4 w-4" aria-hidden="true" />;
  }
  if (preference === "light") {
    return <Sun className="h-4 w-4" aria-hidden="true" />;
  }
  return <Moon className="h-4 w-4" aria-hidden="true" />;
}

export function ThemeButton() {
  const { preference, cyclePreference } = useTheme();
  const label = LABELS[preference];

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={cyclePreference}
      aria-label={`Theme: ${label}`}
      title={`Theme: ${label}`}
    >
      <ThemeIcon preference={preference} />
    </Button>
  );
}

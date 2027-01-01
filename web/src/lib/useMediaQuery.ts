import { useEffect, useState } from "react";

function getMatches(query: string, defaultValue: boolean): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return defaultValue;
  }
  try {
    return window.matchMedia(query).matches;
  } catch {
    return defaultValue;
  }
}

/**
 * Subscribes to a CSS media query. Safe when `matchMedia` is missing (for
 * example in tests or older embeds) and returns `defaultValue` there.
 */
export function useMediaQuery(query: string, defaultValue = false): boolean {
  const [matches, setMatches] = useState(() => getMatches(query, defaultValue));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    let mediaQuery: MediaQueryList;
    try {
      mediaQuery = window.matchMedia(query);
    } catch {
      return;
    }

    setMatches(mediaQuery.matches);

    const handleChange = (event: MediaQueryListEvent) => {
      setMatches(event.matches);
    };

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }
    if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
    return;
  }, [query]);

  return matches;
}

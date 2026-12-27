import { useEffect, useState } from "react";

// Minimal History-API router. Old v1 paths redirect to their new homes.
const REDIRECTS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^\/desk\/([^/]+)$/, (m) => `/episodes/${m[1]}`],
  [/^\/desk\/?$/, () => "/episodes"],
  [/^\/spend\/?$/, () => "/usage"],
];

const listeners = new Set<() => void>();

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to !== location.pathname + location.search) (opts.replace ? history.replaceState : history.pushState).call(history, null, "", to);
  window.scrollTo({ top: 0 });
  listeners.forEach((l) => l());
}

function current() {
  for (const [re, to] of REDIRECTS) {
    const m = location.pathname.match(re);
    if (m) {
      history.replaceState(null, "", to(m) + location.search);
      break;
    }
  }
  return { path: location.pathname, query: new URLSearchParams(location.search) };
}

export function useRoute() {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const on = () => setRoute(current());
    listeners.add(on);
    window.addEventListener("popstate", on);
    return () => {
      listeners.delete(on);
      window.removeEventListener("popstate", on);
    };
  }, []);
  return route;
}

// ---------------------------------------------------------------- theme

export type ThemePref = "system" | "dark" | "light";

function resolve(pref: ThemePref): "dark" | "light" {
  if (pref !== "system") return pref;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function applyTheme(pref: ThemePref) {
  document.documentElement.dataset.theme = resolve(pref);
  localStorage.setItem("h3.studio.theme", pref);
}

export function useTheme(): [ThemePref, (p: ThemePref) => void] {
  const [pref, setPref] = useState<ThemePref>(() => (localStorage.getItem("h3.studio.theme") as ThemePref) || "light");
  useEffect(() => {
    applyTheme(pref);
    if (pref !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const on = () => applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [pref]);
  return [pref, setPref];
}

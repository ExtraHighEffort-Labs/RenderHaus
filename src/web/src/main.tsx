import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./styles.css";
import { applyTheme, type ThemePref } from "./lib/router";
import { App } from "./App";

// Apply the saved theme before first paint (no flash).
applyTheme((localStorage.getItem("h3.studio.theme") as ThemePref) || "light");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

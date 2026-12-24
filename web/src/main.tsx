import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { followViewport } from "./lib/viewport.ts";
import { vanishingScrollbars } from "./lib/scrollbars.ts";
import "./styles/tokens.css";
import "./styles/app.css";

followViewport();
vanishingScrollbars();
createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

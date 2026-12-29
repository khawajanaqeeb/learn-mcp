import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { KpiDashboard } from "./KpiDashboard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiDashboard />
  </StrictMode>,
);

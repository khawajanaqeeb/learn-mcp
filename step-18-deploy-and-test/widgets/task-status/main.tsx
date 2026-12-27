import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { TaskStatus } from "./TaskStatus";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);

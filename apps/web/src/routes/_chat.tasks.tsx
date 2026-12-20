import { createFileRoute } from "@tanstack/react-router";
import { DuetTasksPage } from "../components/tasks/DuetTasksPage";

export const Route = createFileRoute("/_chat/tasks")({
  validateSearch: (raw): { task?: string; card?: string; triage?: boolean } => ({
    ...(typeof raw.task === "string" && raw.task.trim() ? { task: raw.task.slice(0, 200) } : {}),
    ...(typeof raw.card === "string" && raw.card.trim() ? { card: raw.card.slice(0, 400) } : {}),
    ...(raw.triage === true || raw.triage === "1" || raw.triage === "true" ? { triage: true } : {}),
  }),
  component: DuetTasksPage,
});

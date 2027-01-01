import type { TripRole } from "./api";

export type AccessAction = "edit_plan" | "edit_trip" | "manage_members" | "delete_trip" | "add_idea" | "mark" | "tick";

// Mirrors the server's role table (internal/app/trips_service.go). Fail closed: an unknown role or action is denied.
export function allows(role: TripRole, action: AccessAction): boolean {
  switch (role) {
    case "owner":
      return (
        action === "edit_plan" ||
        action === "edit_trip" ||
        action === "manage_members" ||
        action === "delete_trip" ||
        action === "add_idea" ||
        action === "mark" ||
        action === "tick"
      );
    case "editor":
      return action === "edit_plan" || action === "edit_trip" || action === "add_idea" || action === "mark" || action === "tick";
    case "viewer":
      return action === "add_idea" || action === "mark" || action === "tick";
    default:
      return false;
  }
}

// Shared by the control plane and the dashboard project form.
export const TEAM_DISPLAY_PREFIX = "ob-team-x11-"
export const PROJECT_VOLUME_PREFIX = "ob-proj-"
export const PROJECT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/
export const PROJECT_NAME_MAX = 80
export const PROJECT_DESCRIPTION_MAX = 500
export const RESERVED_PROJECT_SLUGS = new Set([
  "company",
  "shared",
  "global",
  "system",
  "admin",
  "user",
  "users",
  "agent",
  "temp",
  "upload",
  "projects",
  "project",
  "default",
  "desktop",
  "root",
  "personal",
  "none",
  "_system",
])

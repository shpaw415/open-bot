export type ProjectInfo = {
  id: string
  name: string
  path: string
  category?: "shared" | "plugins" | "general"
  createdAt: number
  shared?: boolean
  slug?: string
  role?: "viewer" | "editor" | "admin"
  readOnly?: boolean
  archived?: boolean
  visibility?: "restricted" | "company"
  mountPending?: boolean
}

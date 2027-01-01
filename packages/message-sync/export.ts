// An old control server returns raw daemon JSON for the same URL. Require
// the applied projection in the response before offering it for download.
export const EXPORT_HEADER = "X-Open-Bot-Conversation-Export"
export const TRANSCRIPT = "transcript-v1"
export const DIAGNOSTICS = "diagnostics-v1"

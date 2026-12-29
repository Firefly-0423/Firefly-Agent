/** Maps a real local child identity to its least-privilege primitive. The two
 * special owners (March 7th and Welt) are never generic file-tool children. */
export const researchPool = ["research", "knowledge", "documents-data"] as const;
export const ordinaryCompanions = {
  researcher: [...researchPool, "strategy-planning", "coordination-debug"],
  coder: ["implementation", "architecture", "tooling-skills", "ops-release"],
} as const;
export function ordinaryCapability(id: string): "researcher" | "coder" | undefined {
  for (const capability of ["researcher", "coder"] as const) {
    if (ordinaryCompanions[capability].some(partner => partner === id)) return capability;
  }
  return undefined;
}

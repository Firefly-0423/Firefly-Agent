// The online demo does not ship the run-avatar artwork.
export const RUN_AVATAR_URLS = {
  working: "",
  done: "",
} as const;

export function getRunAvatarUrl(_processing: boolean): string | null {
  return null;
}

export function getSpecialistRunAvatarUrl(_assetFileName: string, _running: boolean): string | null {
  return null;
}

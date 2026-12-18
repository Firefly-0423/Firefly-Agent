/** Main-only synchronous admission ownership; session projection also consults it. */
interface SessionRunOwner {
  runId: string;
  abort: () => void;
  settled: Promise<void>;
}
export const sessionRunOwners = new Map<string, SessionRunOwner>();

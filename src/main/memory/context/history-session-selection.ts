/** Metadata ranks authorized actors; neither titles nor matching scores are evidence. */
export const TITLE_CANDIDATE_LIMIT = 128;
export const HISTORY_PARTITION_SIZE = 31;
export const HISTORY_RESERVE_SIZE = 8;
export interface HistorySessionSelection {
  text: string;
  titles: ReadonlyMap<object, string>;
}
export function rankHistoryActors(actors: readonly object[], selection?: HistorySessionSelection): object[] {
  if (!selection || actors.length <= HISTORY_PARTITION_SIZE) return [...actors];
  const query = selection.text.slice(0, 1024).normalize("NFKC").toLowerCase();
  const ranked = actors.slice(0, TITLE_CANDIDATE_LIMIT).map((actor, position) => {
    const title = (selection.titles.get(actor) ?? "").slice(0, 160).normalize("NFKC").toLowerCase().trim();
    const exact = title.length >= 2 && query.includes(title);
    let score = exact ? 1000 + title.length : 0;
    for (const word of new Set(title.match(/[\p{L}\p{N}]+/gu) ?? [])) {
      if (word.length >= 2 && query.includes(word)) score += Math.min(word.length, 32);
      else if (/^\p{Script=Han}+$/u.test(word)) {
        const pairs = new Set(Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)));
        for (const pair of pairs) if (query.includes(pair)) score++;
      }
    }
    return { actor, position, score };
  });
  ranked.sort((a, b) => b.score - a.score || a.position - b.position);
  return [...ranked.map(item => item.actor), ...actors.slice(TITLE_CANDIDATE_LIMIT)];
}
// A normal chat turn must not start a second native source capture pass.
export function explicitlyRequestsHistory(text: string): boolean {
  // Prefer a missed follow-up to treating a passing mention or refusal as a request.
  if (text.length > 1024 || /(?:不要|不用|别|別|无需|禁止|不必|不想|\b(?:not|never|don['’]t|avoid)\b)/iu.test(text)) return false;
  const question = text.trim();
  return /^(?:请|麻烦|帮我|请帮我|你|你还)?(?:回忆|查找|搜一下|找一下|查一下|回顾|还记得|記得|记得).{0,24}(?:上次|上回|之前|以前|历史|会话|对话)/u.test(question)
    || /^(?:我们|你|我)?(?:上次|上回|之前|以前).{0,16}(?:聊|提到|说|讨论|决定|约定).{0,12}(?:什么|哪|谁|吗|多少|怎么|[?？])/u.test(question)
    || /^(?:please )?(?:(?:what|where|when|how|who) (?:did|was|were)|do you remember|recall|look up|find|search|summarize)\b.{0,96}\b(?:last time|previous conversation|previous chat|earlier conversation|chat history)\b/iu.test(question);
}

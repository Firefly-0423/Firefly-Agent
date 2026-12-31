import { extractPreference } from "../core/extractor";
import { assertContextSecretFree } from "../core/source-secret-screen";
import { NATURAL_JOB_LIMITS } from "./natural-automation";

/** A cheap, conservative wake hint, never authority to store a fact or send content.
 * The runner still reopens the precise authenticated source at dispatch. */
export function eligibleNaturalSource(raw: string): boolean {
  if (typeof raw !== "string" || raw.length > NATURAL_JOB_LIMITS.userChars) return false;
  const s = raw.normalize("NFKC").trim();
  if (!s || /[\r\n?？“”「」"\x60]|https?:\/\//iu.test(s)) return false;
  const local = extractPreference(raw);
  if (local.kind === "rejected" || ["temporary", "sensitive", "ambiguous"].includes(local.reason)) return false;
  if (/(?:请)?(?:记住|忘掉|忘了|忘记|纠正)|\b(?:remember|forget|correct|today|tonight|temporarily)\b/iu.test(s)) return false;
  try { assertContextSecretFree(raw); } catch { return false; }
  return /^(?:我(?:平时|通常|一般|习惯|一直|经常|常用|默认|总是|喜欢|不喜欢|更喜欢|偏好|倾向|最喜欢|最常用)|我的(?:编辑器|母语|称呼|偏好)|(?:请)?叫我\s*\S|[^:：.!。]{1,32}是我习惯用的称呼|I (?:always |usually |generally |normally |really |often )?(?:prefer|like|love|use|work with|dislike|avoid|speak|don't like|don't use)\b|my (?:favorite|preferred|editor|shell|language|nickname)\b|call me\s+\S)/iu.test(s);
}

/** No production Chat grant for cloud natural extraction exists yet. Validate *before*
 * capacity discovery and again at the actual outbound URL; never follow redirects. */
export function requireNaturalLoopback(address: string): string {
  try {
    const u = new URL(address);
    if ((u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "[::1]") && !u.username && !u.password) return u.origin;
  } catch { /* same neutral denial for an invalid address */ }
  throw Error("MEMORY_NATURAL_DESTINATION_DENIED");
}

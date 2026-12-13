export const TTS_TEXT_CONVERTER_VERSION = 1;

/**
 * Convert Markdown assistant text into plain speech-friendly text.
 * Strips fenced code blocks, HTML comments/tags, URLs (keeping link/image labels),
 * and Markdown punctuation while preserving readable prose.
 */
export function markdownToSpeechText(markdown: string): string {
  if (!markdown) return "";

  let text = markdown.replace(/\r\n?/g, "\n");

  // Strip fenced code blocks (```...``` or ~~~...~~~)
  text = text.replace(/```[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[\s\S]*?~~~/g, "\n");

  // Strip HTML comments and internal markers
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // Images: ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");

  // Links: [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Reference-style links: [label][ref] -> label
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");

  // Bare URLs (http/https)
  text = text.replace(/https?:\/\/\S+/g, "");

  // Inline code: `code` -> code
  text = text.replace(/`([^`]*)`/g, "$1");

  // HTML tags
  text = text.replace(/<[^>]+>/g, "");

  // Headings, blockquotes, horizontal rules, list markers
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  text = text.replace(/^[ \t]*>[ \t]?/gm, "");
  text = text.replace(/^[ \t]*(?:[-*_]){3,}[ \t]*$/gm, "");
  text = text.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, "");

  // Emphasis and strikethrough
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(\*|_)(.*?)\1/g, "$2");
  text = text.replace(/~~(.*?)~~/g, "$1");

  // Collapse excess whitespace and blank lines
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");

  return text.trim();
}

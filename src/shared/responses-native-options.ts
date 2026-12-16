export function isOfficialOpenAIEndpoint(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim());
    return url.origin === "https://api.openai.com" && !url.username && !url.password && !url.search && !url.hash &&
      /^(?:\/|\/v1(?:\/responses)?\/?)?$/.test(url.pathname);
  } catch { return false; }
}
export function isNativeResponsesCompactionEndpoint(transport: string | undefined, baseUrl: string, model: string): boolean {
  return transport === "responses" && isOfficialOpenAIEndpoint(baseUrl) &&
    /^gpt-[56](?:[.\-]|$)/i.test(model) && !/(?:audio|realtime|image|transcribe|tts)/i.test(model);
}

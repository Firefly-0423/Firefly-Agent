// 子进程原始输出字节的解码规则，受限命令通道与传统 Shell 通道共用：
// 先严格按 UTF-8；失败则按 GBK（简体中文 Windows 的 CP936）；最后宽松 UTF-8。
const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });
let gbkDecoder: typeof utf8StrictDecoder | null = null;
try { gbkDecoder = new TextDecoder("gbk"); } catch { /* 精简 ICU 环境保留 UTF-8 回退。 */ }

export function decodeShellOutputBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  try { return utf8StrictDecoder.decode(bytes); }
  catch {
    if (gbkDecoder) { try { return gbkDecoder.decode(bytes); } catch { /* 最后宽松解码。 */ } }
    return Buffer.from(bytes).toString("utf8");
  }
}

/**
 * 输出在字节上限处被截断时使用：上限可能落在一个多字节字符中间，
 * 先尝试去掉末尾至多 3 个不完整的 UTF-8 字节，使严格 UTF-8 解码成功，避免误判成 GBK。
 */
export function decodeTruncatedShellOutputBytes(bytes: Uint8Array): string {
  for (let trim = 0; trim <= 3 && trim <= bytes.length; trim += 1) {
    try { return utf8StrictDecoder.decode(bytes.subarray(0, bytes.length - trim)); } catch { /* 继续裁剪 */ }
  }
  return decodeShellOutputBytes(bytes);
}

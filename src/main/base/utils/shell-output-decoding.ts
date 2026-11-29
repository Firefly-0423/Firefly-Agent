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

function utf8SequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/**
 * 输出在字节上限处被截断时使用：上限可能落在一个多字节字符中间。
 * 仅当末尾恰好是一个有效但不完整的 UTF-8 序列（起始字节后跟少于其声明数量的有效续字节），
 * 且其前面的内容能严格按 UTF-8 解码时，才去掉这段不完整字节；
 * 其他情况（含 GBK 等完整字符）原样交给 decodeShellOutputBytes，不裁剪。
 */
export function decodeTruncatedShellOutputBytes(bytes: Uint8Array): string {
  try { return utf8StrictDecoder.decode(bytes); } catch { /* 检查末尾是否为被截断的 UTF-8 序列 */ }
  for (let tail = 1; tail <= 3 && tail <= bytes.length; tail += 1) {
    const start = bytes.length - tail;
    const needed = utf8SequenceLength(bytes[start]);
    if (needed <= tail) continue;
    let continuationsValid = true;
    for (let index = start + 1; index < bytes.length; index += 1) {
      if ((bytes[index] & 0xc0) !== 0x80) { continuationsValid = false; break; }
    }
    if (!continuationsValid) continue;
    try { return utf8StrictDecoder.decode(bytes.subarray(0, start)); } catch { break; }
  }
  return decodeShellOutputBytes(bytes);
}

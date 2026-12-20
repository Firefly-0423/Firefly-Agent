import { nativeImage } from "electron";

/** Keep the entire image; the private window owns both the wire limit and the
 * coordinate mapping. None of these transient encodings replace its original. */
export function* desktopOperatorPreviews(png: Buffer) {
  const source = nativeImage.createFromBuffer(png);
  if (source.isEmpty()) return;
  const { width, height } = source.getSize();
  for (const maxEdge of [960, 720, 512]) {
    const scale = maxEdge / Math.max(width, height);
    if (scale >= 1) continue;
    const size = { width: Math.round(width * scale), height: Math.round(height * scale) };
    if (size.width < 2 || size.height < 2) continue;
    const resized = source.resize({ ...size, quality: "good" });
    const actual = resized.getSize();
    if (actual.width === size.width && actual.height === size.height) yield { ...size, png: resized.toPNG() };
  }
}

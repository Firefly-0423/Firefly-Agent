import { nativeImage } from "electron";
import type { DesktopFrame } from "../../platform/computer-use/desktop-action";

type FrameImage = NonNullable<DesktopFrame["image"]>;

/** Compare the original captures, never the model preview. PNG container bytes
 * may differ without a pixel changing. No cropping, tolerance or pixel masking. */
export function samePrivateFramePixels(before: FrameImage, after: FrameImage): boolean {
  const { width, height } = before;
  if (width !== after.width || height !== after.height) return false;
  if (before.png.equals(after.png)) return true;
  let a: Buffer | undefined, b: Buffer | undefined;
  try {
    const decode = (png: Buffer) => {
      const image = nativeImage.createFromBuffer(png);
      const dimensions = image.getSize();
      if (image.isEmpty() || dimensions.width !== width || dimensions.height !== height) return;
      return image.toBitmap();
    };
    a = decode(before.png);
    b = decode(after.png);
    return !!a && !!b && a.length === width * height * 4 && a.equals(b);
  } catch { return false; }
  finally { a?.fill(0); b?.fill(0); }
}

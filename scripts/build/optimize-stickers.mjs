import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

export const MAX_DIMENSION = 512;
export const MAX_BYTES = 600 * 1024; // 614,400 bytes
export const DEFAULT_STICKERS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/renderer/public/stickers",
);

const COMPARE_STICKERS = [
  "tea.png",
  "good-morning.png",
  "cheer.png",
  "hug.png",
  "flustered.png",
  "cake.png",
  "wink-tongue.png",
  "amazed.png",
];

function listPngFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".png"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function checkStickers(dir = DEFAULT_STICKERS_DIR, options = {}) {
  const maxDimension = options.maxDimension ?? MAX_DIMENSION;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const files = listPngFiles(dir);
  const violations = [];
  let totalBytes = 0;
  let largestFile = null;
  let largestBytes = 0;

  if (files.length === 0) {
    violations.push({ file: dir, reason: "no PNG files found" });
  }

  for (const file of files) {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    totalBytes += stat.size;
    if (stat.size > largestBytes) {
      largestBytes = stat.size;
      largestFile = file;
    }

    const meta = await sharp(filePath).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width <= 0 || height <= 0) {
      violations.push({ file, reason: "invalid image dimensions" });
    } else if (width > maxDimension || height > maxDimension) {
      violations.push({
        file,
        reason: `dimensions ${width}x${height} exceed ${maxDimension}x${maxDimension}`,
      });
    }
    if (stat.size > maxBytes) {
      violations.push({
        file,
        reason: `size ${stat.size} bytes exceeds ${maxBytes} bytes`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    count: files.length,
    totalBytes,
    largestFile,
    largestBytes,
    violations,
  };
}

async function renderOptimizedPng(inputBufferOrPath, targetSize = MAX_DIMENSION) {
  return sharp(inputBufferOrPath)
    .resize(targetSize, targetSize, {
      fit: "contain",
      kernel: "lanczos3",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    // Palette quantisation is lossy but invisible at the sizes stickers are shown (at most ~212 px);
    // it is what brings a 512 px sticker from ~1 MB to ~130 KB. `effort` alone would switch it on implicitly.
    .png({
      palette: true,
      compressionLevel: 9,
      effort: 10,
      adaptiveFiltering: true,
    })
    .toBuffer();
}

async function buildCompareSheet(beforeBuffers, afterBuffers, outPath) {
  const cellSize = 128;
  const pad = 12;
  const cols = beforeBuffers.length;
  const halfWidth = cols * cellSize + (cols + 1) * pad;
  const halfHeight = 2 * cellSize + 3 * pad;
  const totalWidth = halfWidth * 2;
  const totalHeight = halfHeight;

  const panels = [
    { xOffset: 0, bg: { r: 255, g: 255, b: 255, alpha: 1 } },
    { xOffset: halfWidth, bg: { r: 30, g: 30, b: 30, alpha: 1 } },
  ];

  const composites = [];
  for (const panel of panels) {
    const panelBg = await sharp({
      create: { width: halfWidth, height: halfHeight, channels: 4, background: panel.bg },
    })
      .png()
      .toBuffer();
    composites.push({ input: panelBg, left: panel.xOffset, top: 0 });

    for (let i = 0; i < cols; i++) {
      const left = panel.xOffset + pad + i * (cellSize + pad);
      const beforeThumb = await sharp(beforeBuffers[i].buffer)
        .resize(cellSize, cellSize, {
          fit: "contain",
          kernel: "lanczos3",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();
      const afterThumb = await sharp(afterBuffers[i].buffer)
        .resize(cellSize, cellSize, {
          fit: "contain",
          kernel: "lanczos3",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();

      composites.push({ input: beforeThumb, left, top: pad });
      composites.push({ input: afterThumb, left, top: pad * 2 + cellSize });
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await sharp({
    create: {
      width: totalWidth,
      height: totalHeight,
      channels: 4,
      background: { r: 128, g: 128, b: 128, alpha: 1 },
    },
  })
    .composite(composites)
    .png({ compressionLevel: 9 })
    .toFile(outPath);
}

export async function optimizeStickers(dir = DEFAULT_STICKERS_DIR, options = {}) {
  const targetSize = options.maxDimension ?? MAX_DIMENSION;
  const compareOut = options.compareOut ?? null;
  const files = listPngFiles(dir);

  const compareSet = new Set(COMPARE_STICKERS.filter((name) => files.includes(name)));
  for (const name of files) {
    if (compareSet.size >= 8) break;
    compareSet.add(name);
  }

  const beforeSamples = [];
  const afterSamples = [];
  let beforeBytes = 0;
  let afterBytes = 0;

  let skipped = 0;
  for (const file of files) {
    const filePath = path.join(dir, file);
    const inputBuffer = fs.readFileSync(filePath);
    beforeBytes += inputBuffer.length;

    // Already optimised stickers are left untouched: quantising them again would only lose quality.
    const meta = await sharp(inputBuffer).metadata();
    if ((meta.width ?? 0) <= targetSize && (meta.height ?? 0) <= targetSize && inputBuffer.length <= MAX_BYTES) {
      afterBytes += inputBuffer.length;
      skipped += 1;
      continue;
    }

    const outputBuffer = await renderOptimizedPng(inputBuffer, targetSize);
    fs.writeFileSync(filePath, outputBuffer);
    afterBytes += outputBuffer.length;

    if (compareOut && compareSet.has(file)) {
      beforeSamples.push({ file, buffer: inputBuffer });
      afterSamples.push({ file, buffer: outputBuffer });
    }
  }

  if (compareOut && beforeSamples.length > 0) {
    await buildCompareSheet(beforeSamples, afterSamples, compareOut);
  }

  return { count: files.length, skipped, beforeBytes, afterBytes };
}

function parseArgs(argv) {
  let check = false;
  let dir = DEFAULT_STICKERS_DIR;
  let compareOut = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--dir" && argv[i + 1]) {
      dir = path.resolve(argv[++i]);
    } else if (arg === "--compare" && argv[i + 1]) {
      compareOut = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { check, dir, compareOut };
}

async function main() {
  const { check, dir, compareOut } = parseArgs(process.argv.slice(2));
  if (check) {
    const result = await checkStickers(dir);
    if (!result.ok) {
      for (const v of result.violations) {
        console.error(`[check] FAIL ${v.file}: ${v.reason}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(
      `[check] OK: ${result.count} PNGs, ${(result.totalBytes / 1048576).toFixed(2)} MB total, largest ${result.largestFile} (${(result.largestBytes / 1024).toFixed(2)} KB)`,
    );
    return;
  }

  const summary = await optimizeStickers(dir, { compareOut });
  console.log(
    `[optimize] ${summary.count} PNGs (${summary.skipped} already optimised): ${(summary.beforeBytes / 1048576).toFixed(2)} MB -> ${(summary.afterBytes / 1048576).toFixed(2)} MB`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

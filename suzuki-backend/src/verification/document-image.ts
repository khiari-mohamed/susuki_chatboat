import { inflateSync } from 'zlib';
import sharp from 'sharp';

/** An image or a PDF, as received from the customer or prepared for one more reading. */
export interface DocumentImage {
  buffer: Buffer;
  mimetype: string;
}

const PDF_MIME = 'application/pdf';
const JPEG_QUALITY = 92;
/** Longest PDF object header searched before its `stream` keyword. */
const MAX_HEADER_LENGTH = 2_000;
const MAX_INFLATED_BYTES = 150 * 1024 * 1024;

const toJpeg = async (image: sharp.Sharp): Promise<DocumentImage> => ({
  buffer: await image.jpeg({ quality: JPEG_QUALITY }).toBuffer(),
  mimetype: 'image/jpeg',
});

/** Phones store the orientation beside the pixels: it is applied here, the OCR may ignore it. */
export async function uprightDocument(document: DocumentImage): Promise<DocumentImage> {
  if (document.mimetype === PDF_MIME) return document;
  try {
    const { orientation } = await sharp(document.buffer).metadata();
    if (!orientation || orientation === 1) return document;
    return await toJpeg(sharp(document.buffer).autoOrient());
  } catch {
    return document; // format unknown to sharp (HEIC…): sent as received
  }
}

/** The document turned clockwise, or null when no image can be decoded. */
export async function rotateDocument(document: DocumentImage, angle: 90 | 270): Promise<DocumentImage | null> {
  try {
    const source = document.mimetype === PDF_MIME ? await extractPdfImage(document.buffer) : document.buffer;
    return source ? await toJpeg(sharp(source).autoOrient().rotate(angle)) : null;
  } catch {
    return null;
  }
}

/** The largest image of a PDF: JPEG as is, or plain 8-bit gray/RGB pixels. */
export async function extractPdfImage(pdf: Buffer): Promise<Buffer | null> {
  const text = pdf.toString('latin1');
  let best: { area: number; size: number; header: string; data: Buffer; width: number; height: number } | null = null;

  for (let at = text.indexOf('stream'); at >= 0; at = text.indexOf('stream', at + 6)) {
    if (text.slice(at - 3, at) === 'end') continue;
    const before = text.slice(Math.max(0, at - MAX_HEADER_LENGTH), at);
    const header = before.slice(before.lastIndexOf(' obj') + 1);
    if (!/\/Subtype\s*\/Image\b/.test(header)) continue;

    const width = Number(/\/Width\s+(\d+)/.exec(header)?.[1] ?? 0);
    const height = Number(/\/Height\s+(\d+)/.exec(header)?.[1] ?? 0);
    const start = at + 6 + (text.startsWith('\r\n', at + 6) ? 2 : 1);
    const end = text.indexOf('endstream', start);
    if (end < 0) break;

    const area = width * height;
    const size = end - start;
    if (area > 0 && (!best || area > best.area || (area === best.area && size > best.size))) {
      best = { area, size, header, data: pdf.subarray(start, end), width, height };
    }
    at = end;
  }
  if (!best) return null;

  const data = /\/FlateDecode\b/.test(best.header)
    ? inflateSync(best.data, { maxOutputLength: MAX_INFLATED_BYTES })
    : best.data;
  if (/\/DCTDecode\b/.test(best.header)) return data;

  const channels = data.length / best.area;
  if (channels !== 1 && channels !== 3) return null;
  return sharp(data, { raw: { width: best.width, height: best.height, channels } }).png().toBuffer();
}

import { describe, expect, it } from '@jest/globals';
import { deflateSync } from 'zlib';
import sharp from 'sharp';
import { extractPdfImage, rotateDocument, uprightDocument } from './document-image';

const JPEG = 'image/jpeg';
const PDF = 'application/pdf';

/** 60 x 30, red on the left half and blue on the right half. */
async function picture(): Promise<Buffer> {
  const half = await sharp({ create: { width: 30, height: 30, channels: 3, background: 'blue' } }).png().toBuffer();
  return sharp({ create: { width: 60, height: 30, channels: 3, background: 'red' } })
    .composite([{ input: half, left: 30, top: 0 }])
    .jpeg({ quality: 100 })
    .toBuffer();
}

const pdfImage = (id: number, width: number, height: number, filter: string, data: Buffer) =>
  Buffer.concat([
    Buffer.from(
      `${id} 0 obj\r\n<</Type/XObject/Subtype/Image/Width ${width}/Height ${height}/ColorSpace/DeviceRGB` +
        `/BitsPerComponent 8${filter}/Length ${data.length}>>\r\nstream\r\n`,
    ),
    data,
    Buffer.from('\r\nendstream\r\nendobj\r\n'),
  ]);

const pdf = (...objects: Buffer[]) =>
  Buffer.concat([
    Buffer.from('%PDF-1.7\r\n1 0 obj\r\n<</Length 4>>\r\nstream\r\nq Q \r\nendstream\r\nendobj\r\n'),
    ...objects,
    Buffer.from('%%EOF'),
  ]);

async function topPixel(image: Buffer): Promise<string> {
  const { data } = await sharp(image).extract({ left: 15, top: 2, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return data[0] > data[2] ? 'red' : 'blue';
}

describe('document-image', () => {
  it('turns an image clockwise by 90° and by 270°', async () => {
    const document = { buffer: await picture(), mimetype: JPEG };

    const quarter = await rotateDocument(document, 90);
    const threeQuarters = await rotateDocument(document, 270);

    expect(await sharp(quarter!.buffer).metadata()).toMatchObject({ width: 30, height: 60 });
    expect(await topPixel(quarter!.buffer)).toBe('red');
    expect(await topPixel(threeQuarters!.buffer)).toBe('blue');
  });

  it('applies the orientation stored by the phone, and leaves other images untouched', async () => {
    const plain = { buffer: await picture(), mimetype: JPEG };
    const phone = { buffer: await sharp(plain.buffer).withMetadata({ orientation: 6 }).toBuffer(), mimetype: JPEG };

    const upright = await uprightDocument(phone);

    expect(await sharp(upright.buffer).metadata()).toMatchObject({ width: 30, height: 60 });
    expect(await uprightDocument(plain)).toBe(plain);
  });

  it('extracts the largest JPEG of a PDF, then turns it', async () => {
    const large = await picture();
    const small = await sharp(large).resize(10, 5).jpeg().toBuffer();
    const file = pdf(pdfImage(2, 10, 5, '/Filter/DCTDecode', small), pdfImage(3, 60, 30, '/Filter/DCTDecode', large));

    expect(await sharp((await extractPdfImage(file))!).metadata()).toMatchObject({ width: 60, height: 30 });
    const turned = await rotateDocument({ buffer: file, mimetype: PDF }, 90);
    expect(turned?.mimetype).toBe(JPEG);
    expect(await sharp(turned!.buffer).metadata()).toMatchObject({ width: 30, height: 60 });
  });

  it('extracts an image stored as compressed pixels', async () => {
    const pixels = await sharp(await picture()).raw().toBuffer();
    const image = await extractPdfImage(pdf(pdfImage(2, 60, 30, '/Filter[/FlateDecode]', deflateSync(pixels))));

    expect(await sharp(image!).metadata()).toMatchObject({ width: 60, height: 30 });
  });

  it('gives nothing when there is no image it can decode', async () => {
    expect(await rotateDocument({ buffer: pdf(), mimetype: PDF }, 90)).toBeNull();
    expect(await rotateDocument({ buffer: Buffer.alloc(200), mimetype: 'image/heic' }, 90)).toBeNull();
    const unknown = { buffer: Buffer.alloc(200), mimetype: 'image/heic' };
    expect(await uprightDocument(unknown)).toBe(unknown);
  });
});

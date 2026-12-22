import { degrees, PageSizes, PDFDocument, rgb, StandardFonts } from 'pdf-lib';

import { ActionError } from '../../core/errors';
import type { JsonValue } from '../../core/http/types';
import { refused } from '../../core/limits';
import type { FileInput } from '../../core/props';
import { getTargetPages, mapVisualToIntrinsic, normalizedRotation, toBytes } from './common';

interface UnpdfModule {
  getDocumentProxy(data: Uint8Array): Promise<unknown>;
  extractText(pdf: unknown, options: { mergePages: boolean }): Promise<{ text: string; totalPages: number }>;
}
// eslint-disable-next-line @typescript-eslint/no-implied-eval -- the only way a CJS build can load the ESM-only `unpdf`; TS must not down-level this import().
const importEsm = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<unknown>;

const MOST_PAGES = 10_000;

function assertPages(count: number): void {
  if (count > MOST_PAGES) throw refused(`A PDF can have at most ${MOST_PAGES} pages.`);
}

export async function textOf(file: unknown): Promise<string> {
  const bytes = toBytes(file, 'PDF File');
  try {
    const unpdf = (await importEsm('unpdf')) as UnpdfModule;
    const pdf = await unpdf.getDocumentProxy(bytes);
    const { text } = await unpdf.extractText(pdf, { mergePages: true });
    return text;
  } catch (err) {
    throw refused(`Failed to extract text: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function pageCountOf(file: unknown): Promise<number> {
  const bytes = toBytes(file, 'PDF File');
  try {
    const doc = await PDFDocument.load(bytes);
    return doc.getPageCount();
  } catch (err) {
    throw refused(`Failed to read PDF: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function pdfOf(text: string): Promise<Uint8Array> {
  const [pageWidth, pageHeight] = PageSizes.A4;
  const margin = 50;
  const topMargin = 70;
  const fontSize = 12;
  const lineSpacing = 5;
  const paragraphSpacing = 8;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const lineHeight = font.heightAtSize(fontSize) + lineSpacing;
  const maxWidth = pageWidth - margin * 2;
  let page = doc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - topMargin;
  const advance = (): void => {
    y -= lineHeight;
    if (y < margin + lineHeight) {
      assertPages(doc.getPageCount() + 1);
      page = doc.addPage([pageWidth, pageHeight]);
      y = pageHeight - topMargin;
    }
  };
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = `${line}${word} `;
      if (font.widthOfTextAtSize(candidate, fontSize) > maxWidth && line !== '') {
        page.drawText(line.trimEnd(), { x: margin, y, size: fontSize, font });
        line = `${word} `;
        advance();
      } else {
        line = candidate;
      }
    }
    if (line.trim() !== '') {
      page.drawText(line.trimEnd(), { x: margin, y, size: fontSize, font });
      advance();
    }
    y -= paragraphSpacing;
  }
  return doc.save();
}

export async function pdfOfImage(image: FileInput): Promise<Uint8Array> {
  const bytes = toBytes(image.data, 'Image');
  const doc = await PDFDocument.create();
  const [pageWidth, pageHeight] = PageSizes.A4;
  const page = doc.addPage([pageWidth, pageHeight]);
  const ext = (image.filename.split('.').pop() ?? '').toLowerCase();
  const mime = (image.mimeType ?? '').toLowerCase();
  let embedded;
  if (ext === 'png' || mime.includes('png')) {
    embedded = await doc.embedPng(bytes);
  } else if (ext === 'jpg' || ext === 'jpeg' || mime.includes('jpeg') || mime.includes('jpg')) {
    embedded = await doc.embedJpg(bytes);
  } else {
    throw refused(`Unsupported image format "${ext || mime || 'unknown'}" — expected PNG or JPEG.`);
  }
  const margin = 30;
  const scaled = embedded.scaleToFit(pageWidth - margin * 2, pageHeight - margin * 2);
  page.drawImage(embedded, {
    x: (pageWidth - scaled.width) / 2,
    y: (pageHeight - scaled.height) / 2,
    width: scaled.width,
    height: scaled.height,
  });
  return doc.save();
}

export async function merge(files: JsonValue[]): Promise<Uint8Array> {
  const merged = await PDFDocument.create();
  for (let i = 0; i < files.length; i++) {
    const entry = files[i] as JsonValue;
    const source =
      entry !== null && typeof entry === 'object' && !Array.isArray(entry) && 'file' in entry
        ? (entry as { file: unknown }).file
        : entry;
    try {
      const doc = await PDFDocument.load(toBytes(source, `PDF file ${i + 1}`));
      assertPages(merged.getPageCount() + doc.getPageCount());
      const copied = await merged.copyPages(doc, doc.getPageIndices());
      for (const page of copied) merged.addPage(page);
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw refused(`Failed to read PDF file ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return merged.save();
}

interface PageRange {
  startPage: number;
  endPage: number;
}
/** Expand one inclusive, 1-indexed range (negatives count from the end) to page indices. */
function rangeToIndexes(range: PageRange, totalPages: number): number[] {
  const { startPage, endPage } = range;
  if (startPage === 0 || endPage === 0) throw refused('Range start/end must be a non-zero number.');
  if (Math.abs(startPage) > totalPages || Math.abs(endPage) > totalPages) {
    throw refused('Range start/end must be within the total number of pages.');
  }
  const start = startPage < 0 ? totalPages + startPage : startPage - 1;
  const end = endPage < 0 ? totalPages + endPage : endPage - 1;
  if (start > end) throw refused(`Range start (${startPage}) must be less than end (${endPage}).`);
  return Array.from({ length: end - start + 1 }, (_, idx) => start + idx);
}
function asPageRanges(value: JsonValue): PageRange[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw refused('"pageRanges" must be a non-empty JSON array of { startPage, endPage }.');
  }
  return value.map((raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw refused('Each page range must be an object { startPage, endPage }.');
    }
    const start = Number((raw as Record<string, unknown>).startPage);
    const end = Number((raw as Record<string, unknown>).endPage);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw refused('startPage and endPage must be numbers.');
    }
    return { startPage: start, endPage: end };
  });
}
function pagesOf(ranges: PageRange[], totalPages: number): number[] {
  const indexes: number[] = [];
  for (const range of ranges) {
    const added = rangeToIndexes(range, totalPages);
    assertPages(indexes.length + added.length);
    for (const index of added) indexes.push(index);
  }
  return indexes;
}

export async function extractPages({
  file,
  pageRanges,
}: {
  file: unknown;
  pageRanges: JsonValue;
}): Promise<Uint8Array> {
  const src = await PDFDocument.load(toBytes(file, 'PDF File'));
  const total = src.getPageCount();
  const indexes = pagesOf(asPageRanges(pageRanges), total);
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, indexes);
  for (const page of copied) out.addPage(page);
  return out.save();
}

interface TextItem {
  text: string;
  applyToAllPages: boolean;
  pageNumber?: number;
  distanceFromLeft: number;
  distanceFromTop: number;
  font: string;
  fontSize: number;
  lineSpacing: number;
}
function asTextItems(value: JsonValue): TextItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw refused('"textItems" must be a non-empty JSON array.');
  }
  return value.map((raw) => {
    const rec = raw as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof rec.text !== 'string') {
      throw refused('Each text item needs at least a "text" string.');
    }
    return {
      text: rec.text,
      applyToAllPages: rec.applyToAllPages === true,
      ...(rec.pageNumber !== undefined ? { pageNumber: Number(rec.pageNumber) } : {}),
      distanceFromLeft: Number(rec.distanceFromLeft ?? 0),
      distanceFromTop: Number(rec.distanceFromTop ?? 0),
      font: typeof rec.font === 'string' ? rec.font : StandardFonts.Helvetica,
      fontSize: Number(rec.fontSize ?? 11),
      lineSpacing: Number(rec.lineSpacing ?? 1.15),
    };
  });
}

export async function addText({
  file,
  textItems,
}: {
  file: unknown;
  textItems: JsonValue;
}): Promise<Uint8Array> {
  const doc = await PDFDocument.load(toBytes(file, 'PDF File'));
  const pages = doc.getPages();
  const fontCache = new Map<string, Awaited<ReturnType<typeof doc.embedFont>>>();
  for (const item of asTextItems(textItems)) {
    if (item.fontSize <= 0) throw refused(`Font Size must be greater than 0 (got ${item.fontSize}).`);
    if (item.lineSpacing <= 0)
      throw refused(`Line Spacing must be greater than 0 (got ${item.lineSpacing}).`);
    const cleanText = item.text.replace(/\r\n|\r/g, '\n');
    let embedded = fontCache.get(item.font);
    if (!embedded) {
      embedded = await doc.embedFont(item.font);
      fontCache.set(item.font, embedded);
    }
    const lineHeight = item.fontSize * item.lineSpacing;
    for (const page of getTargetPages(pages, item.applyToAllPages, item.pageNumber, 'a text item')) {
      const { width, height } = page.getSize();
      const rotation = normalizedRotation(page.getRotation().angle ?? 0);
      const landscape = rotation === 90 || rotation === 270;
      const vWidth = landscape ? height : width;
      const vHeight = landscape ? width : height;
      const anchorY = vHeight - item.distanceFromTop;
      const { iX, iY, mappedRotation } = mapVisualToIntrinsic(
        item.distanceFromLeft,
        anchorY,
        vWidth,
        vHeight,
        rotation,
      );
      page.drawText(cleanText, {
        x: iX,
        y: iY,
        size: item.fontSize,
        font: embedded,
        color: rgb(0, 0, 0),
        lineHeight,
        rotate: degrees(mappedRotation),
      });
    }
  }
  return doc.save();
}

interface ImageItem {
  imageData: unknown;
  extension: string;
  applyToAllPages: boolean;
  pageNumber?: number;
  distanceFromLeft: number;
  distanceFromTop: number;
  scale: number;
}
function asImageItems(value: JsonValue): ImageItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw refused('"imageItems" must be a non-empty JSON array.');
  }
  return value.map((raw) => {
    const rec = raw as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw refused('Each image item must be an object.');
    }
    const image = (rec.image ?? rec.imageFile) as { data?: unknown; filename?: unknown; mimeType?: unknown };
    const filename = typeof image?.filename === 'string' ? image.filename : '';
    const declared = typeof rec.extension === 'string' ? rec.extension : '';
    const extension = ((filename.split('.').pop() ?? '') || declared).toLowerCase();
    return {
      imageData: image?.data ?? rec.data,
      extension,
      applyToAllPages: rec.applyToAllPages === true,
      ...(rec.pageNumber !== undefined ? { pageNumber: Number(rec.pageNumber) } : {}),
      distanceFromLeft: Number(rec.distanceFromLeft ?? 0),
      distanceFromTop: Number(rec.distanceFromTop ?? 0),
      scale: Number(rec.scale ?? 1),
    };
  });
}

export async function addImages({
  file,
  imageItems,
}: {
  file: unknown;
  imageItems: JsonValue;
}): Promise<Uint8Array> {
  const doc = await PDFDocument.load(toBytes(file, 'PDF File'));
  const pages = doc.getPages();
  let index = 0;
  for (const item of asImageItems(imageItems)) {
    index += 1;
    if (item.scale <= 0)
      throw refused(`Image Scale must be greater than 0 (got ${item.scale}) for item ${index}.`);
    const bytes = toBytes(item.imageData, `image item ${index}`);
    let embedded;
    if (item.extension === 'png') {
      embedded = await doc.embedPng(bytes);
    } else if (item.extension === 'jpg' || item.extension === 'jpeg') {
      embedded = await doc.embedJpg(bytes);
    } else {
      throw refused(
        `Unsupported image format "${item.extension || 'unknown'}" for item ${index} (PNG/JPEG only).`,
      );
    }
    const dims = embedded.scale(item.scale);
    for (const page of getTargetPages(pages, item.applyToAllPages, item.pageNumber, `image item ${index}`)) {
      const { width, height } = page.getSize();
      const rotation = normalizedRotation(page.getRotation().angle ?? 0);
      const landscape = rotation === 90 || rotation === 270;
      const vWidth = landscape ? height : width;
      const vHeight = landscape ? width : height;
      const anchorY = vHeight - item.distanceFromTop - dims.height;
      const { iX, iY, mappedRotation } = mapVisualToIntrinsic(
        item.distanceFromLeft,
        anchorY,
        vWidth,
        vHeight,
        rotation,
      );
      page.drawImage(embedded, {
        x: iX,
        y: iY,
        width: dims.width,
        height: dims.height,
        rotate: degrees(mappedRotation),
      });
    }
  }
  return doc.save();
}

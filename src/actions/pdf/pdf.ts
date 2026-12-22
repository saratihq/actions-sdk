import { defineAction } from '../../core/action';
import { isolated } from '../../core/isolated';
import { refused } from '../../core/limits';
import { file, type FileInput, json, longText, shortText } from '../../core/props';
import type * as Work from './pdf.work';

/** PDF utilities — no-auth actions on `pdf-lib` + `unpdf` (MIT); type ids are snake_case (the namespace forbids uppercase). */

/** A file an action produces, in the SDK's file-output shape (see `slack.get_file`). */
export interface PdfFileResult {
  file: FileInput;
  name: string;
  mimetype: string;
  size: number;
}

const pdf = isolated<typeof Work>(require.resolve('./pdf.work'), 'file');

const PDF_MIME = 'application/pdf';

function pdfResult(bytes: Uint8Array, filename: string): PdfFileResult {
  const data = Buffer.from(bytes);
  const name = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
  return {
    file: { filename: name, data, mimeType: PDF_MIME },
    name,
    mimetype: PDF_MIME,
    size: data.byteLength,
  };
}

export const EXTRACT_TEXT_TYPE = 'pdf.extract_text';
export interface ExtractTextResult {
  text: string;
}
export const extractText = defineAction({
  type: EXTRACT_TEXT_TYPE,
  name: 'Extract Text',
  description: 'Extract the text content from a PDF file.',
  auth: { type: 'none' },
  props: {
    file: file({ label: 'PDF File', required: true }),
  },
  run: async ({ props }): Promise<ExtractTextResult> => ({
    text: await pdf('textOf', 'PDF', props.file.data),
  }),
});

export const PAGE_COUNT_TYPE = 'pdf.pdf_page_count';
export interface PageCountResult {
  pageCount: number;
}
export const pdfPageCount = defineAction({
  type: PAGE_COUNT_TYPE,
  name: 'PDF Page Count',
  description: 'Get the number of pages in a PDF file.',
  auth: { type: 'none' },
  props: {
    file: file({ label: 'PDF File', required: true }),
  },
  run: async ({ props }): Promise<PageCountResult> => ({
    pageCount: await pdf('pageCountOf', 'PDF', props.file.data),
  }),
});

export const TEXT_TO_PDF_TYPE = 'pdf.text_to_pdf';
export const textToPdf = defineAction({
  type: TEXT_TO_PDF_TYPE,
  name: 'Text to PDF',
  description: 'Render plain text into an A4 PDF, wrapping lines to fit the page.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Text', required: true }),
  },
  run: async ({ props }): Promise<PdfFileResult> =>
    pdfResult(await pdf('pdfOf', 'text', props.text), 'text.pdf'),
});

export const IMAGE_TO_PDF_TYPE = 'pdf.image_to_pdf';
export const imageToPdf = defineAction({
  type: IMAGE_TO_PDF_TYPE,
  name: 'Image to PDF',
  description: 'Place a PNG/JPEG image onto an A4 PDF page, scaled to fit.',
  auth: { type: 'none' },
  props: {
    image: file({ label: 'Image', description: 'A PNG or JPEG image.', required: true }),
  },
  run: async ({ props }): Promise<PdfFileResult> =>
    pdfResult(await pdf('pdfOfImage', 'image', props.image), `${props.image.filename}.pdf`),
});

export const MERGE_PDFS_TYPE = 'pdf.merge_pdfs';
export const mergePdfs = defineAction({
  type: MERGE_PDFS_TYPE,
  name: 'Merge PDFs',
  description: 'Merge multiple PDF files into a single PDF document.',
  auth: { type: 'none' },
  props: {
    files: json({
      label: 'PDF Files',
      description: 'A JSON array of PDF files (or { file } wrappers) to merge, in order.',
      required: true,
    }),
    outputFileName: shortText({
      label: 'Output File Name',
      required: false,
      defaultValue: 'merged-document',
    }),
  },
  run: async ({ props }): Promise<PdfFileResult> => {
    if (!Array.isArray(props.files) || props.files.length < 2) {
      throw refused('At least 2 PDF files are required for merging.');
    }
    const name =
      props.outputFileName && props.outputFileName.length > 0 ? props.outputFileName : 'merged-document';
    return pdfResult(await pdf('merge', 'list of PDFs', props.files), name);
  },
});

export const EXTRACT_PAGES_TYPE = 'pdf.extract_pdf_pages';
export const extractPdfPages = defineAction({
  type: EXTRACT_PAGES_TYPE,
  name: 'Extract PDF Pages',
  description: 'Extract or reorder pages from a PDF into a new document.',
  auth: { type: 'none' },
  props: {
    file: file({ label: 'PDF File', required: true }),
    pageRanges: json({
      label: 'Page Ranges',
      description: 'A JSON array of { startPage, endPage } (1-indexed; negatives count from the end).',
      required: true,
    }),
  },
  run: async ({ props }): Promise<PdfFileResult> => {
    const input = { file: props.file.data, pageRanges: props.pageRanges };
    return pdfResult(await pdf('extractPages', 'PDF', input), props.file.filename);
  },
});

export const ADD_TEXT_TYPE = 'pdf.add_text_to_pdf';
export const addTextToPdf = defineAction({
  type: ADD_TEXT_TYPE,
  name: 'Add Text to PDF',
  description: 'Stamp text onto pages of an existing PDF at a given position.',
  auth: { type: 'none' },
  props: {
    file: file({ label: 'PDF File', required: true }),
    textItems: json({
      label: 'Text Items to Insert',
      description:
        'A JSON array of { text, applyToAllPages, pageNumber, distanceFromLeft, distanceFromTop, font, fontSize, lineSpacing }.',
      required: true,
    }),
  },
  run: async ({ props }): Promise<PdfFileResult> => {
    const input = { file: props.file.data, textItems: props.textItems };
    return pdfResult(await pdf('addText', 'PDF', input), `text_stamped_${props.file.filename}`);
  },
});

export const ADD_IMAGE_TYPE = 'pdf.add_image_to_pdf';
export const addImageToPdf = defineAction({
  type: ADD_IMAGE_TYPE,
  name: 'Add Image to PDF',
  description: 'Stamp a PNG/JPEG image onto pages of an existing PDF at a given position.',
  auth: { type: 'none' },
  props: {
    file: file({ label: 'PDF File', required: true }),
    imageItems: json({
      label: 'Image Items to Insert',
      description:
        'A JSON array of { image: { filename, data }, applyToAllPages, pageNumber, distanceFromLeft, distanceFromTop, scale }.',
      required: true,
    }),
  },
  run: async ({ props }): Promise<PdfFileResult> => {
    const input = { file: props.file.data, imageItems: props.imageItems };
    return pdfResult(await pdf('addImages', 'PDF', input), `image_stamped_${props.file.filename}`);
  },
});

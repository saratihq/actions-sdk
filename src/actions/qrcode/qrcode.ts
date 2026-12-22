import { defineAction } from '../../core/action';
import { ActionError } from '../../core/errors';
import { isolated } from '../../core/isolated';
import { refused } from '../../core/limits';
import { dropdown, type FileInput, longText, number } from '../../core/props';
import type * as Work from './qrcode.work';

/** QR Code utility — a no-auth action backed by `qrcode` (MIT). */

type ErrorCorrectionLevel = 'L' | 'M' | 'Q' | 'H';

const qrcode = isolated<typeof Work>(require.resolve('./qrcode.work'));

/** The picture grows with the square of it; a reader needs 4. */
const WIDEST_MARGIN = 100;

export const TEXT_TO_QRCODE_TYPE = 'qrcode.text_to_qrcode';
export interface QrCodeResult {
  file: FileInput;
  name: string;
  mimetype: string;
  size: number;
}

export const textToQrcode = defineAction({
  type: TEXT_TO_QRCODE_TYPE,
  name: 'Text to QR Code',
  description: 'Encode text into a QR code PNG image.',
  auth: { type: 'none' },
  props: {
    text: longText({ label: 'Content', required: true }),
    errorCorrectionLevel: dropdown<ErrorCorrectionLevel, false>({
      label: 'Error Correction Level',
      required: false,
      defaultValue: 'M',
      options: [
        { label: 'Low (~7%)', value: 'L' },
        { label: 'Medium (~15%)', value: 'M' },
        { label: 'Quartile (~25%)', value: 'Q' },
        { label: 'High (~30%)', value: 'H' },
      ],
    }),
    margin: number({ label: 'Quiet-zone margin (modules)', required: false, defaultValue: 4 }),
  },
  run: async ({ props }): Promise<QrCodeResult> => {
    if (props.text.length === 0) {
      throw new ActionError({
        code: 'invalid_input',
        message: 'Content must not be empty.',
        retryable: false,
      });
    }
    const margin = props.margin ?? 4;
    if (margin > WIDEST_MARGIN) throw refused(`The margin can be at most ${WIDEST_MARGIN} modules.`);
    const data = await qrcode('pngOf', 'content', {
      text: props.text,
      errorCorrectionLevel: props.errorCorrectionLevel ?? 'M',
      margin,
    });
    const name = 'qr-code.png';
    return {
      file: { filename: name, data, mimeType: 'image/png' },
      name,
      mimetype: 'image/png',
      size: data.byteLength,
    };
  },
});

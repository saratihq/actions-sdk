import { type QRCodeErrorCorrectionLevel, toBuffer } from 'qrcode';

export interface QrInput {
  text: string;
  errorCorrectionLevel: QRCodeErrorCorrectionLevel;
  margin: number;
}

export const pngOf = ({ text, ...options }: QrInput): Promise<Buffer> => toBuffer(text, options);

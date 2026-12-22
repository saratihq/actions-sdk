import { createSign } from 'node:crypto';

export function sign({ text, privateKey, algorithm }: Record<'text' | 'privateKey' | 'algorithm', string>) {
  try {
    return createSign(algorithm).update(text, 'utf8').sign(privateKey, 'base64');
  } catch (err) {
    throw new Error(`RSA signing failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

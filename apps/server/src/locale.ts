import { english } from './english.js';
import { translateMessage } from '@kaba/shared';
export { uiRegion } from '@kaba/shared';

export function trK(text: string, ...args: unknown[]) {
  return translateMessage(english, text, args);
}

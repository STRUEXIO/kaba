import { english } from './english';
import { translateMessage } from '@kaba/shared/native';
export { uiRegion } from '@kaba/shared/native';

export function trK(text: string, ...args: unknown[]) {
  return translateMessage(english, text, args);
}

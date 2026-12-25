import { trK } from '../locale';
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import { Platform } from 'react-native';

/** Gerätename für die Liste „Angemeldete Apps“ im Web */
export function deviceLabel(): string {
  const name = Device.deviceName?.trim();
  const model = Device.modelName?.trim();
  if (name && model && !name.includes(model)) return `${name} (${model})`;
  return name || model || (Platform.OS === 'ios' ? 'iPhone' : trK("Android-Gerät"));
}

export const randomBytes = (n: number) => Crypto.getRandomBytes(n);
export const newId = () => Crypto.randomUUID();

export async function pkceS256(verifier: string): Promise<string> {
  const b64 = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

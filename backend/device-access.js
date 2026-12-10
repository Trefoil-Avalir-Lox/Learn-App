import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Remote devices use the same private workspace and SQLite file as the laptop.
export function deviceAccess(env) {
  if (!env.LEARN_DEVICE_ORIGIN) return undefined;
  const origin = new URL(env.LEARN_DEVICE_ORIGIN);
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/')
    throw new Error('LEARN_DEVICE_ORIGIN muss eine HTTPS-Adresse ohne Pfad sein.');
  if (!env.LEARN_DEVICE_PASSWORD || env.LEARN_DEVICE_PASSWORD.length < 16 || !env.LEARN_TLS_CERT || !env.LEARN_TLS_KEY)
    throw new Error('Gerätezugriff benötigt TLS-Zertifikat, privaten Schlüssel und ein Passwort mit mindestens 16 Zeichen.');
  const basic = 'Basic ' + Buffer.from('student:' + env.LEARN_DEVICE_PASSWORD).toString('base64');
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest(basic);
  return {
    origin, bind: env.LEARN_BIND_ADDRESS || '127.0.0.1',
    tls: { cert: readFileSync(env.LEARN_TLS_CERT), key: readFileSync(env.LEARN_TLS_KEY) },
    authorized(header) { return timingSafeEqual(expected, digest(header || '')); }
  };
}

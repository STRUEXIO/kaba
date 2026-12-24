// 0.76: Zeitzone ausdrücklich (Erwartungen rechnen in Europe/Berlin), auch ohne TZ in der Umgebung
process.env.TZ ??= 'Europe/Berlin';
// Integrationstests laufen nur mit KABA_TEST_DATABASE_URL (eigene, wegwerfbare Datenbank!)
const url = process.env.KABA_TEST_DATABASE_URL;
if (url) {
  process.env.DATABASE_URL = url;
  process.env.KABA_DATA_DIR ??= '/tmp/kaba-test-data';
  process.env.KABA_SECRET ??= 'test-secret-0123456789-0123456789-0123456789';
  process.env.KABA_URL ??= 'http://localhost:3999';
}

// Post-build check (ADR-0008 §6, R-09): the browser bundle must not contain server code or the key's name.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { fileURLToPath } from 'node:url';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
const banned = [/TWELVE_DATA_API_KEY/, /twelveDataAdapter/, /api\.twelvedata\.com/, /node:(http|fs|module|path)/, /apikey=/i];
const problems = [];
for (const f of files(dist).filter((x) => /\.(js|html|css|map)$/.test(x))) {
  const text = readFileSync(f, 'utf8');
  for (const re of banned) if (re.test(text)) problems.push(`${f.slice(dist.length)}: ${re}`);
}
if (problems.length) {
  console.error(`bundle check FAILED:\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`bundle check ok: ${files(dist).length} files, no server code or key name`);

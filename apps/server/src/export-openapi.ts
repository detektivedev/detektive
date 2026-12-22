import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOpenApiDocument } from './app.js';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, '../dist/openapi.json');

mkdirSync(dirname(outPath), { recursive: true });
const document = getOpenApiDocument();
writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
console.log(`Wrote OpenAPI 3.2 spec to ${outPath}`);

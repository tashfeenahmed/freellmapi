import { fileURLToPath } from 'node:url';

const entry = new URL('./dist/index.js', import.meta.url);
process.argv = [process.execPath, fileURLToPath(entry), 'mcp', ...process.argv.slice(2)];
await import(entry.href);

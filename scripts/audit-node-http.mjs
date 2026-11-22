import fs from 'node:fs';
import path from 'node:path';

let foundAny = false;

function scan(dir) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir);
  for (const entry of entries) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      scan(full);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx') || entry.endsWith('.js')) {
      const content = fs.readFileSync(full, 'utf8');
      const hasHttpImport =
        /from\s+['"](?:node:)?https?['"]/.test(content) ||
        /require\(['"](?:node:)?https?['"]\)/.test(content) ||
        /import\(['"](?:node:)?https?['"]\)/.test(content);
      if (hasHttpImport) {
        console.error('[UNSUPPORTED NODE HTTP/HTTPS IMPORT]:', full);
        foundAny = true;
      }
      if (content.includes('https.get') || content.includes('http.get')) {
        console.error('[UNSUPPORTED HTTPS.GET / HTTP.GET INVOCATION]:', full);
        foundAny = true;
      }
    }
  }
}

console.log('Auditing src/ and worker/ for unsupported Node http/https usage...');
scan('src');
scan('worker');

if (foundAny) {
  console.error('FAILED: Unsupported Node http/https usage found in application sources!');
  process.exit(1);
} else {
  console.log('SUCCESS: Zero Node http/https usage found across all application sources.');
}

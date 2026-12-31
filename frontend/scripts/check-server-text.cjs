/*
 * Fails when the server has a message for store staff that the Arabic list lacks, and when a listed message
 * would not come out as its Arabic.
 */
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { collect } = require('./server-messages.cjs');

const SRC = path.join(__dirname, '..', 'src');
const words = JSON.parse(fs.readFileSync(path.join(SRC, 'i18n', 'server-messages.ar.json'), 'utf8'));
const problems = [];

for (const [text, where] of collect().found) if (!(text in words)) problems.push(`no Arabic for ${where}: ${text}`);

// Run the real lookup on an example of every entry.
const code = ts.transpileModule(fs.readFileSync(path.join(SRC, 'lib', 'server-text.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const loaded = { exports: {} };
new Function('require', 'module', 'exports', code)(() => ({ default: words, __esModule: true }), loaded, loaded.exports);

for (const [english, arabic] of Object.entries(words)) {
  const sample = (s) => s.replace(/\{(\d+)\}/g, (_, n) => `X${n}`).replace(/\{n\}/g, '7');
  const got = loaded.exports.toArabic(sample(english));
  if (got !== sample(arabic)) problems.push(`comes out wrong: ${english}\n    ${got}`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('Every server message for store staff has Arabic text.');

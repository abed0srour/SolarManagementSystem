/*
 * Fails when a screen shows English that is written into the code instead of
 * the translation files, so an Arabic user would read it in English; and when
 * it asks for a translation that is not there, which shows the key's name.
 *
 * Put the text in src/i18n/messages/en.json and ar.json and use t('...').
 * A block that is meant to stay English (a sample of a printed document) can be
 * marked with a `data-untranslated` attribute.
 */
const ts = require('typescript');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
/** Attributes and object fields whose text ends up on screen. */
const SHOWN = /^(placeholder|title|label|aria-label|alt|description|subtitle|confirmLabel|emptyMessage|message|hint|header)$/;
/** Text that reads the same in every language: units, codes, file types, examples, names. */
const SAME_EVERYWHERE = [
  /^(kWh|kWp|kW)\b\/?$/,
  /^(USD|LBP|XXXXXXXX|PNG, JPG.*|\.zip|\.json\.gz|&copy;|Fagot Systems)$/,
  /^(Dancing Script|Great Vibes|Caveat)$/,
  /^[\w.]+@[\w.]+$/,
  /^e\.g\. [\w.]+@[\w.]+$/,
  /^(sku,|PAN-)/,
  /^https?:\/\//,
];
/** Page metadata is built on the server, outside the translation provider. */
const SKIPPED_FILES = new Set(['app/layout.tsx']);

const hasWords = (text) => /[A-Za-z]{3,}/.test(text) && !SAME_EVERYWHERE.some((rule) => rule.test(text));

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : /\.tsx?$/.test(e.name) && !/\.(spec|test|d)\./.test(e.name) ? [full] : [];
  });
}

/** Every piece of hard-coded text in one file, as { node, text, line }. */
function findText(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  const add = (node, text, kind) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (hasWords(clean)) found.push({ node, kind, text: clean, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  };
  /** The literals an expression can evaluate to. */
  const literals = (node, kind) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text, kind);
    else if (ts.isTemplateExpression(node)) add(node, node.head.text + node.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join(''), kind);
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach((n) => literals(n, kind));
    else if (ts.isBinaryExpression(node) && /^(\|\||\?\?|&&)$/.test(node.operatorToken.getText())) literals(node.right, kind);
    else if (ts.isParenthesizedExpression(node)) literals(node.expression, kind);
  };
  (function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some((p) => p.name?.getText() === 'data-untranslated')) return;
    if (ts.isJsxText(node)) add(node, node.text, 'jsx');
    else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) literals(node.expression, 'expr');
    else if (ts.isJsxAttribute(node) && SHOWN.test(node.name.getText()) && node.initializer)
      literals((ts.isJsxExpression(node.initializer) && node.initializer.expression) || node.initializer, ts.isStringLiteral(node.initializer) ? 'attr' : 'expr');
    else if (ts.isPropertyAssignment(node) && SHOWN.test(node.name.getText())) literals(node.initializer, 'expr');
    else if (ts.isCallExpression(node) && /^(toast(\.\w+)?|alert|confirm|setError|setMessage)$/.test(node.expression.getText()))
      node.arguments.forEach((a) => literals(a, 'expr'));
    ts.forEachChild(node, visit);
  })(source);
  return { source, found };
}

/** Every t('key') in one file that has no text in one of the languages. */
function missingKeys(file, languages) {
  const code = fs.readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const prefixes = ['', ...[...code.matchAll(/useTranslations\('([\w.]+)'\)/g)].map((m) => `${m[1]}.`)];
  const missing = [];
  (function visit(node) {
    if (ts.isCallExpression(node) && /^t(\.rich)?$/.test(node.expression.getText()) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      const key = node.arguments[0].text;
      for (const [language, messages] of Object.entries(languages)) {
        if (!prefixes.some((prefix) => prefix + key in messages))
          missing.push({ key, language, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  })(source);
  return missing;
}

const flatten = (object, prefix = '', out = {}) => {
  for (const [key, value] of Object.entries(object)) {
    if (typeof value === 'object') flatten(value, `${prefix}${key}.`, out);
    else out[prefix + key] = value;
  }
  return out;
};

module.exports = { SRC, sourceFiles, findText, hasWords, SKIPPED_FILES };

if (require.main === module) {
  const languages = Object.fromEntries(
    ['en', 'ar'].map((l) => [l, flatten(require(path.join(SRC, 'i18n', 'messages', `${l}.json`)))]),
  );
  const problems = sourceFiles(SRC).flatMap((file) => {
    const name = path.relative(SRC, file).replace(/\\/g, '/');
    return [
      ...(SKIPPED_FILES.has(name) ? [] : findText(file).found.map((f) => `${name}:${f.line}  not translated: ${f.text}`)),
      ...missingKeys(file, languages).map((m) => `${name}:${m.line}  no ${m.language} text for: ${m.key}`),
    ];
  });
  if (problems.length) {
    console.error(`Screen text problems (${problems.length}):\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log('All screen text goes through the translation files.');
}

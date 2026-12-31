/*
 * Reads every message the server can refuse a request with, out of the backend code.
 * A name or an amount inside a message is written as {0}, {1}, ..., and a count in a list as {n}.
 */
const ts = require('typescript');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'backend', 'src');
/** Seen by the platform owner, schedulers and other machines, not by store staff: these stay in English. */
const NOT_FOR_STAFF = /^(superadmin|cron|sync|auth[\\/]offline)[\\/]|test-harness|supabase-token|tenant-context|tenant-scope|\.spec\.ts$/;
/** Messages about server setup, for whoever runs the server. */
const SETUP = /BACKUP_ENCRYPTION_KEY|SUPABASE_|BLOB_/;

/** The text an expression can produce: one entry for each branch, with {…} marking a value. */
function texts(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return texts(node.expression);
  if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return texts(node.left).flatMap((a) => texts(node.right).map((b) => a + b));
  if (ts.isTemplateExpression(node))
    return node.templateSpans.reduce((all, span) => all.flatMap((a) => inner(span.expression).map((b) => a + b + span.literal.text)), [node.head.text]);
  return ['{}'];
}
/** Inside a template, a choice between two words ("s" or nothing) is a value too. */
const inner = () => ['{}'];
const numbered = (text) => {
  let i = 0;
  return text.replace(/\{\}/g, () => `{${i++}}`);
};

function collect() {
  const found = new Map();
  const unread = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const rel = path.relative(SRC, file);
      if (fs.statSync(file).isDirectory()) walk(file);
      else if (name.endsWith('.ts') && !NOT_FOR_STAFF.test(rel)) {
        const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        // A message kept in a `const` of the same file is read from there.
        const constants = new Map();
        (function gather(node) {
          if (ts.isVariableDeclaration(node) && node.initializer && ts.isStringLiteralLike(node.initializer)) constants.set(node.name.getText(), node.initializer.text);
          ts.forEachChild(node, gather);
        })(source);
        (function visit(node) {
          if (ts.isNewExpression(node) && /Exception$|Error$/.test(node.expression.getText()) && node.arguments?.length) {
            const first = node.arguments[0];
            const named = ts.isIdentifier(first) ? constants.get(first.text) : undefined;
            for (const text of named ? [named] : texts(first)) {
              const where = `${rel.replace(/\\/g, '/')}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
              if (text === '{}') unread.push(`${where} ${node.arguments[0].getText().replace(/\s+/g, ' ').slice(0, 90)}`);
              else if (/[A-Za-z]{3}/.test(text.replace(/\{\}/g, '')) && !SETUP.test(text)) found.set(numbered(text), where);
            }
          }
          // The items a refused delete lists: parts.push(`${n} invoice(s)`), and the words used when none apply.
          const item =
            ts.isCallExpression(node) && node.expression.getText() === 'parts.push'
              ? node.arguments[0]
              : ts.isVariableDeclaration(node) && node.name.getText() === 'details' && node.initializer && ts.isConditionalExpression(node.initializer)
                ? node.initializer.whenFalse
                : undefined;
          if (item) {
            const where = `${rel.replace(/\\/g, '/')}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
            for (const text of texts(item)) found.set(text.replace(/^\{\}/, '{n}'), where);
          }
          ts.forEachChild(node, visit);
        })(source);
      }
    }
  })(SRC);
  return { found, unread };
}

module.exports = { collect };
if (require.main === module) {
  const { found, unread } = collect();
  for (const [text, where] of found) console.log(`${where.split(':')[0].replace(/\.(service|controller)\.ts$/, '')}\t${text}`);
  console.log(`--- ${found.size} messages\n--- not plain text:`);
  console.log(unread.join('\n'));
}

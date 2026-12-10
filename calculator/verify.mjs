// Quick self-check for calculator/index.html: static markup, behaviour in a tiny DOM stub, and HTTP serve.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, 'index.html');
const html = readFileSync(file, 'utf8');

let failures = 0;
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failures += 1;
}

// ---------- static markup checks ----------
check('doctype present', /^<!DOCTYPE html>/i.test(html.trim()));
check('html lang set', /<html[^>]*lang="en"/i.test(html));
check('charset meta', /<meta charset="utf-8">/i.test(html));
check('mobile viewport meta', /<meta name="viewport"[^>]*width=device-width/.test(html));
check('display is a live region', /id="display"[^>]*aria-live="polite"/.test(html));
check('button group labelled', /class="keys"[^>]*role="group"[^>]*aria-label=/.test(html));
check('no eval / Function constructor', !/\beval\s*\(|new Function\s*\(/.test(html));

const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
check(`18 buttons found (got ${buttons.length})`, buttons.length === 18);
check('all buttons are type=button', buttons.every((b) => /type="button"/.test(b)));
check('all buttons have an accessible label', buttons.every((b) => /aria-label="[^"]+"/.test(b)));
for (const digit of '0123456789') {
  check(`digit button ${digit}`, buttons.some((b) => b.includes(`data-value="${digit}"`)));
}
for (const action of ['operator', 'decimal', 'equals', 'clear', 'backspace']) {
  check(`${action} control present`, buttons.some((b) => b.includes(`data-action="${action}"`)));
}
for (const op of ['+', '-', '*', '/']) {
  check(`operator ${op} present`, buttons.some((b) => b.includes(`data-value="${op}"`)));
}

// ---------- behaviour checks with a minimal DOM stub ----------
function element() {
  return {
    textContent: '',
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    addEventListener() {},
    querySelectorAll: () => [],
    focus() {},
    blur() {}
  };
}

const elements = { display: element(), expression: element(), keys: element() };
let keydown = null;

const stubDocument = {
  getElementById: (id) => elements[id] || element(),
  querySelectorAll: () => [],
  querySelector: () => null,
  addEventListener(type, fn) { if (type === 'keydown') keydown = fn; },
  activeElement: null
};

const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
check('inline script found', Boolean(scriptMatch));

if (scriptMatch) {
  const sandbox = { document: stubDocument, setTimeout, clearTimeout, console };
  try {
    vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'calculator-inline.js' });
    check('script initialises without errors', true);
  } catch (error) {
    check(`script initialises without errors (${error.message})`, false);
  }
}

check('keyboard handler registered', typeof keydown === 'function');

if (typeof keydown === 'function') {
  const press = (key) => keydown({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault() {},
    stopPropagation() {}
  });
  const seq = (keys) => { keys.forEach(press); return elements.display.textContent; };

  check('7 * 8 = 56', seq(['Escape', '7', '*', '8', 'Enter']) === '56');
  check('1.5 + 2.5 = 4', seq(['Escape', '1', '.', '5', '+', '2', '.', '5', 'Enter']) === '4');
  check('9 / 3 = 3', seq(['Escape', '9', '/', '3', 'Enter']) === '3');
  check('8 - 10 = -2', seq(['Escape', '8', '-', '1', '0', 'Enter']) === '-2');
  check('0.1 + 0.2 = 0.3 (no float noise)', seq(['Escape', '0', '.', '1', '+', '0', '.', '2', 'Enter']) === '0.3');
  check('divide by zero shows error', seq(['Escape', '1', '/', '0', 'Enter']) === 'Cannot divide by zero');
  check('typing after error resets', seq(['5']) === '5');
  check('backspace edits entry', seq(['Escape', '1', '2', '3', 'Backspace']) === '12');
  check('chained operators evaluate left to right', seq(['Escape', '2', '+', '3', '*', '4', 'Enter']) === '20');
  check('operator can be replaced', seq(['Escape', '5', '+', '*', '3', 'Enter']) === '15');
  check('second decimal point ignored', seq(['Escape', '1', '.', '.', '5']) === '1.5');
  check('comma works as decimal key', seq(['Escape', '1', ',', '5']) === '1.5');
  check('leading zeros collapsed', seq(['Escape', '0', '0', '7']) === '7');
  check('clear resets display', seq(['Escape']) === '0');
}

// ---------- HTTP serve smoke test ----------
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

const response = await new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});
await new Promise((resolve) => server.close(resolve));

check('serves HTTP 200', response.status === 200);
check('served page contains calculator', response.body.includes('id="display"'));
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
process.exit(failures === 0 ? 0 : 1);

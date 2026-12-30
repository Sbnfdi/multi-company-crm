// Scope/TDZ audit for src/: catches the Phase Q crash class — identifiers
// referenced but never defined in that component (salespeople/online in
// WorkspaceModal, viewLoading in Invoices/Quotes/Opportunities/Inbox) and
// let/const/class bindings read before their declaration in code that runs
// during render (hook dependency arrays, IIFEs, useMemo) — the `req` TDZ
// that bricked the workspace. Deferred callbacks (useEffect, handlers) are
// correctly ignored. Usage: node scripts/scope-audit.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import traversePkg from '@babel/traverse';

const traverse = traversePkg.default || traversePkg;
const BROWSER_GLOBALS = new Set([
  'window', 'document', 'navigator', 'localStorage', 'sessionStorage',
  'location', 'history', 'screen', 'matchMedia', 'getComputedStyle',
  'devicePixelRatio', 'innerWidth', 'innerHeight', 'scrollTo',
  'addEventListener', 'removeEventListener', 'dispatchEvent', 'postMessage',
  'alert', 'confirm', 'prompt', 'print', 'open', 'close', 'focus', 'blur',
  'name', 'length', 'event', 'origin', 'self', 'top', 'parent', 'frames',
  'opener', 'closed', 'status', 'frameElement', 'speechSynthesis', 'caches',
  'Notification', 'Image', 'Audio', 'Worker', 'WebSocket', 'EventSource',
  'XMLHttpRequest', 'DOMParser', 'XMLSerializer', 'MutationObserver',
  'ResizeObserver', 'IntersectionObserver', 'PerformanceObserver',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
  'cancelIdleCallback', 'indexedDB', 'visualViewport', 'isSecureContext',
  'HTMLElement', 'Element', 'Node', 'SVGElement', 'Event', 'CustomEvent',
  'File', 'FileReader', 'Blob', 'FormData', 'Headers', 'Request', 'Response',
]);

export function auditSrc(srcDir) {
  const globals = new Set([...Object.getOwnPropertyNames(globalThis), ...BROWSER_GLOBALS]);
  const issues = [];
  for (const file of readdirSync(srcDir).filter(f => /\.(jsx?|mjs)$/.test(f)).sort()) {
    const code = readFileSync(join(srcDir, file), 'utf8');
    const ast = parse(code, { sourceType: 'module', plugins: ['jsx'] });
    traverse(ast, {
      JSXOpeningElement(p) {
        let n = p.node.name;
        while (n && n.type === 'JSXMemberExpression') n = n.object;
        if (n && n.type === 'JSXIdentifier' && /^[A-Z]/.test(n.name)
          && !p.scope.getBinding(n.name) && !globals.has(n.name)) {
          issues.push(`${file}:${n.loc.start.line} UNDEFINED-JSX ${n.name}`);
        }
      },
      ReferencedIdentifier(p) {
        const name = p.node.name;
        const binding = p.scope.getBinding(name);
        if (!binding) {
          if (!globals.has(name)) issues.push(`${file}:${p.node.loc.start.line} UNDEFINED ${name}`);
          return;
        }
        if (!['let', 'const', 'class'].includes(binding.kind)) return;
        if (binding.path.isCatchClause() || binding.path.parent?.type === 'CatchClause') return;
        const declEnd = binding.path.node.end ?? binding.identifier.end;
        if (p.node.start >= declEnd || p.node === binding.identifier) return;
        // Reference before declaration: only a TDZ if it runs during the
        // enclosing execution, not inside a deferred callback.
        let cur = p, deferred = false, immediate = false;
        while (cur && cur.scope !== binding.scope) {
          const parent = cur.parentPath;
          if (parent && (parent.isArrowFunctionExpression()
            || parent.isFunctionExpression() || parent.isFunctionDeclaration())) {
            const fnParent = parent.parentPath;
            if (fnParent?.isCallExpression() && fnParent.node.callee === parent.node) {
              immediate = true; // IIFE
            } else if (fnParent?.isCallExpression() && fnParent.node.arguments.includes(parent.node)) {
              const callee = fnParent.node.callee;
              const calleeName = callee?.name || callee?.property?.name;
              if (calleeName === 'useMemo') immediate = true; else deferred = true;
            } else deferred = true;
            break;
          }
          cur = parent;
        }
        if (!deferred || immediate) {
          issues.push(`${file}:${p.node.loc.start.line} TDZ ${name} (declared line ${binding.identifier.loc.start.line})`);
        }
      },
    });
  }
  return [...new Set(issues)];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const issues = auditSrc(srcDir);
  console.log(issues.length ? issues.join('\n') : 'CLEAN');
  process.exit(issues.length ? 1 : 0);
}

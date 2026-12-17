import { difference } from './advice.mjs';
import ts from 'typescript';
import { fileDiff } from './shared.mjs';

export const isSource = (path) => /\.(?:[cm]?[jt]sx?)$/i.test(path) && !/\.d\.[cm]?ts$/i.test(path);
export const ignored = (path) =>
  /(^|\/)(\.git|node_modules|dist|out|build|coverage|\.next|\.nuxt|vendor|\.cache)(\/|$)/.test(path);
const testFile = (path) => /(^|\/)(__tests__|tests?|spec)\/|[._-](spec|test)\.[cm]?[jt]sx?$/i.test(path);
const position = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const short = (text) => text.replace(/\s+/g, ' ').slice(0, 140);

function guard(node, owner, file) {
  const checks = [];
  for (let child = node, p = node.parent; p && p !== owner; child = p, p = p.parent) {
    if (ts.isIfStatement(p) && child !== p.expression)
      checks.push(
        child === p.elseStatement
          ? 'else (' + short(p.expression.getText(file)) + ')'
          : short(p.expression.getText(file)),
      );
    if (ts.isConditionalExpression(p) && child !== p.condition)
      checks.push(
        child === p.whenFalse
          ? '!(' + short(p.condition.getText(file)) + ')'
          : short(p.condition.getText(file)),
      );
    if (
      ts.isBinaryExpression(p) &&
      p.right === child &&
      ['&&', '||', '??'].includes(p.operatorToken.getText(file))
    )
      checks.push(short(p.left.getText(file)) + ' ' + p.operatorToken.getText(file));
    if (ts.isCaseClause(p)) checks.push('case ' + short(p.expression.getText(file)));
  }
  return checks.reverse().join(' / ');
}

// No system file access, plugins, dependency loading, type generation or project execution.
function programFor(files) {
  const input = new Map([...files].filter(([path]) => isSource(path)).map(([p, text]) => ['/' + p, text]));
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: true,
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    noEmit: true,
    types: [],
    allowImportingTsExtensions: true,
  };
  const config = files.get('tsconfig.json');
  if (config) {
    const raw = ts.parseConfigFileTextToJson('tsconfig.json', config).config?.compilerOptions;
    if (typeof raw?.baseUrl === 'string' || raw?.paths) {
      options.baseUrl = '/' + (typeof raw.baseUrl === 'string' ? raw.baseUrl.replace(/^\.\/?/, '') : '');
      if (raw.paths && typeof raw.paths === 'object')
        options.paths = Object.fromEntries(
          Object.entries(raw.paths).filter(
            ([, v]) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
          ),
        );
    }
  }
  const host = {
    fileExists: (p) => input.has(p),
    readFile: (p) => input.get(p),
    getSourceFile: (p, v) => (input.has(p) ? ts.createSourceFile(p, input.get(p), v, true) : undefined),
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '/',
    getDirectories: () => [],
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    writeFile: () => {},
  };
  return ts.createProgram([...input.keys()], options, host);
}

export function indexSnapshot(files) {
  const program = programFor(files);
  const checker = program.getTypeChecker();
  const nodes = new Map(),
    ids = new Map(),
    owners = new Map(),
    calls = [],
    errors = [];
  const contracts = [];
  const sources = program.getSourceFiles();
  for (const file of sources) {
    const path = file.fileName.slice(1);
    for (const d of program.getSyntacticDiagnostics(file)) {
      errors.push({
        path,
        line: file.getLineAndCharacterOfPosition(d.start || 0).line + 1,
        text: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      });
    }
    function register(node, name, parent, kind = 'function', body = node.getText(file)) {
      const full = parent ? nodes.get(parent).name + '.' + name : name;
      const stem = path + '::' + full;
      let id = stem,
        i = 1;
      while (nodes.has(id)) id = stem + '@' + ++i;
      const data = {
        id,
        name: full,
        path,
        kind,
        line: position(file, node),
        code: body,
        test: testFile(path),
        unresolved: 0,
        examples: [],
        steps: [],
      };
      nodes.set(id, data);
      ids.set(node, id);
      return id;
    }
    const statements = file.statements.filter(
      (n) =>
        !ts.isImportDeclaration(n) &&
        !ts.isExportDeclaration(n) &&
        !ts.isFunctionDeclaration(n) &&
        !ts.isClassDeclaration(n) &&
        !ts.isInterfaceDeclaration(n) &&
        !ts.isTypeAliasDeclaration(n) &&
        !(ts.isVariableStatement(n) && n.declarationList.declarations.every((d) => ts.isIdentifier(d.name))),
    );
    const moduleId = statements.length
      ? register(statements[0], '<module>', null, 'module', statements.map((n) => n.getText(file)).join('\n'))
      : null;
    function walk(node, parent = null) {
      let owner = parent;
      if (ts.isFunctionDeclaration(node) && node.body) {
        owner = register(node, node.name?.text || 'default', parent);
      } else if (
        (ts.isMethodDeclaration(node) ||
          ts.isConstructorDeclaration(node) ||
          ts.isGetAccessor(node) ||
          ts.isSetAccessor(node)) &&
        node.body
      ) {
        const container =
          node.parent.name?.getText(file) || node.parent.parent?.name?.getText(file) || 'object';
        const method = ts.isConstructorDeclaration(node) ? 'constructor' : node.name.getText(file);
        owner = register(node, container + '.' + method, parent);
        if (ts.isConstructorDeclaration(node)) ids.set(node.parent, owner);
      } else if (
        (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
        node.initializer &&
        ts.isIdentifier(node.name)
      ) {
        const fn = ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer);
        const top = ts.isVariableDeclaration(node) && ts.isSourceFile(node.parent.parent.parent);
        if (fn || top) {
          const prefix = ts.isPropertyDeclaration(node)
            ? (node.parent.name?.getText(file) || 'class') + '.'
            : '';
          owner = register(node, prefix + node.name.text, parent, fn ? 'function' : 'value');
          if (fn) ids.set(node.initializer, owner);
        }
      } else if (
        (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) &&
        !parent
      )
        owner = register(node, node.name.text, null, 'type');
      if (owner !== parent) owners.set(node, owner);
      ts.forEachChild(node, (child) => walk(child, owner));
    }
    walk(file);
    if (moduleId) for (const s of statements) if (!owners.has(s)) owners.set(s, moduleId);
  }

  const symbolId = (expr) => {
    let symbol = checker.getSymbolAtLocation(expr);
    if (!symbol) return;
    if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    for (const d of symbol.declarations || []) if (ids.has(d)) return ids.get(d);
  };
  for (const file of sources) {
    function visit(node, from, owner) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      if (owners.has(node)) {
        from = owners.get(node);
        owner = node;
      }
      if (from) {
        const steps = nodes.get(from).steps;
        const control =
          ts.isIfStatement(node) ||
          ts.isSwitchStatement(node) ||
          ts.isWhileStatement(node) ||
          ts.isForOfStatement(node) ||
          ts.isForInStatement(node) ||
          ts.isForStatement(node) ||
          ts.isConditionalExpression(node);
        const end = ts.isReturnStatement(node) || ts.isThrowStatement(node);
        const action =
          ts.isExpressionStatement(node) ||
          ts.isVariableStatement(node) ||
          (ts.isArrowFunction(node.parent) && node.parent.body === node && !ts.isBlock(node));
        if (control || end || action) {
          const kind = control ? 'branch' : end ? (ts.isThrowStatement(node) ? 'throw' : 'return') : 'step';
          const text = control
            ? (node.condition || node.expression || node).getText(file)
            : node.getText(file);
          steps.push({
            kind,
            line: position(file, node),
            text: short(text),
            guard: guard(node, owner, file),
          });
        }
        let to,
          kind = 'call',
          expr;
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          expr = node.expression;
          const decl = checker.getResolvedSignature(node)?.declaration;
          to = ids.get(decl) || symbolId(expr) || symbolId(expr.name || expr);
          if (!to) {
            const source = nodes.get(from);
            source.unresolved++;
            if (source.examples.length < 6)
              source.examples.push({ line: position(file, node), name: short(expr.getText(file)) });
          }
        } else if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
          expr = node.tagName;
          to = symbolId(expr);
          kind = 'jsx';
        } else if (
          ts.isIdentifier(node) &&
          node.parent.name !== node &&
          !ts.isJsxClosingElement(node.parent)
        ) {
          const p = node.parent;
          if (
            !(p.expression === node && (ts.isCallExpression(p) || ts.isNewExpression(p))) &&
            p.tagName !== node
          ) {
            to = symbolId(node);
            expr = node;
            kind = 'ref';
          }
        }
        if (to && (from !== to || kind === 'call'))
          calls.push({
            from,
            to,
            kind,
            line: position(file, node),
            expr: short(expr.getText(file)),
            invocation: short(node.getText(file)),
            awaited: ts.isAwaitExpression(node.parent),
            guard: guard(node, owner, file),
          });
      }
      ts.forEachChild(node, (child) => visit(child, from, owner));
    }
    visit(file, null, null);
    // Restrict partial-program diagnostics to contract problems. External types
    // and framework config are missing, so these always require verification.
    for (const d of program.getSemanticDiagnostics(file)) {
      if (![2305, 2614, 2724, 2554, 2555, 2556].includes(d.code)) continue;
      const line = file.getLineAndCharacterOfPosition(d.start || 0).line + 1;
      const findOwner = (node) => {
        if (d.start < node.pos || d.start >= node.end) return;
        return ts.forEachChild(node, findOwner) || owners.get(node);
      };
      contracts.push({
        path: file.fileName.slice(1),
        line,
        owner: findOwner(file),
        code: d.code,
        text: ts.flattenDiagnosticMessageText(d.messageText, ' '),
      });
    }
  }
  return { nodes, calls, errors, contracts, fileCount: sources.length };
}

function groupEdges(calls) {
  const map = new Map();
  for (const call of calls) {
    const id = JSON.stringify([call.from, call.to, call.kind]);
    if (!map.has(id)) map.set(id, { id, from: call.from, to: call.to, kind: call.kind, sites: [] });
    map.get(id).sites.push({
      line: call.line,
      invocation: call.invocation,
      awaited: call.awaited,
      guard: call.guard,
      expr: call.expr,
    });
  }
  return map;
}

// Reverse multi-source BFS on ONE revision. Never stitch unrelated old and new calls.
export function callers(snapshot, seeds, redirects = new Map()) {
  const reverse = new Map(),
    targets = new Set();
  for (const { from, to } of snapshot.calls) {
    if (from === to) continue;
    if (!reverse.has(to)) reverse.set(to, []);
    reverse.get(to).push(from);
    if (!snapshot.nodes.get(from).test) targets.add(to);
  }
  const next = new Map(),
    queue = [...seeds].filter((key) => snapshot.nodes.has(key));
  for (const id of redirects.keys()) if (!seeds.has(id)) queue.push(id);
  for (const id of queue) next.set(id, null);
  for (let i = 0; i < queue.length; i++) {
    const to = queue[i];
    for (const from of reverse.get(to) || [])
      if (!next.has(from)) {
        next.set(from, to);
        queue.push(from);
      }
  }
  const paths = [];
  for (const id of queue) {
    if (seeds.has(id) || (targets.has(id) && !snapshot.nodes.get(id).test)) continue;
    const path = [id];
    while (next.get(path.at(-1))) path.push(next.get(path.at(-1)));
    const destination = redirects.get(path.at(-1));
    if (destination && !path.includes(destination)) path.push(destination);
    paths.push(path);
  }
  return { paths, seen: new Set(queue) };
}

export function analyze(base, head, metadata = {}) {
  const a = indexSnapshot(base),
    b = indexSnapshot(head);
  const changed = new Set(),
    indexed = new Map(),
    files = [];
  for (const path of [...new Set([...base.keys(), ...head.keys()])].sort()) {
    const old = base.get(path),
      current = head.get(path);
    if (old === current) continue;
    const { added, removed } = fileDiff(old, current);
    files.push({ path, added, removed, old, current, test: testFile(path), source: isSource(path) });
  }
  for (const id of new Set([...a.nodes.keys(), ...b.nodes.keys()])) {
    const old = a.nodes.get(id),
      current = b.nodes.get(id);
    const state = !old ? 'added' : !current ? 'removed' : old.code !== current.code ? 'modified' : 'same';
    if (state !== 'same') changed.add(id);
    const { name, path, kind, test } = current || old;
    indexed.set(id, { id, name, path, kind, test, old, current, state });
  }
  const oldTargets = new Map(),
    newTargets = new Map();
  const prev = groupEdges(a.calls),
    post = groupEdges(b.calls),
    edges = [];
  for (const key of new Set([...prev.keys(), ...post.keys()])) {
    const old = prev.get(key)?.sites,
      current = post.get(key)?.sites;
    const signature = (sites) =>
      JSON.stringify(sites.map(({ expr, guard, invocation, awaited }) => [expr, guard, invocation, awaited]));
    const state = !old
      ? 'added'
      : !current
        ? 'removed'
        : signature(old) !== signature(current)
          ? 'modified'
          : 'same';
    const { from, to, kind } = prev.get(key) || post.get(key);
    edges.push({ from, to, kind, state, old, current });
    if (state !== 'same' && indexed.get(from).state === 'same') {
      indexed.get(from).rewired = true;
      if (old) oldTargets.set(from, to);
      if (current) newTargets.set(from, to);
    }
  }
  const previous = callers(a, changed, oldTargets),
    next = callers(b, changed, newTargets);
  const visible = new Set([...changed, ...previous.seen, ...next.seen]);
  // Keep downstream helper chains browsable without mixing revisions in a path.
  for (const [snapshot, redirects] of [
    [a, oldTargets],
    [b, newTargets],
  ]) {
    const direct = new Map();
    for (const { from, to } of snapshot.calls) {
      if (!direct.has(from)) direct.set(from, []);
      direct.get(from).push(to);
    }
    const queue = new Set([...changed, ...redirects.keys()]);
    for (const id of queue)
      for (const to of direct.get(id) || []) {
        visible.add(to);
        queue.add(to);
      }
  }
  const paths = new Map();
  for (const [side, graph] of [
    ['old', previous],
    ['current', next],
  ])
    for (const path of graph.paths) {
      const root = path[0];
      if (!paths.has(root)) paths.set(root, { id: root, test: indexed.get(root).test });
      paths.get(root)[side] = path;
    }
  const contracts = difference(a.contracts, b.contracts);
  for (const d of contracts) if (d.owner) visible.add(d.owner);
  return {
    schema: 1,
    metadata,
    files,
    nodes: [...visible].map((id) => indexed.get(id)),
    edges: edges.filter((e) => visible.has(e.from) && visible.has(e.to)),
    impacts: [...paths.values()],
    stats: {
      contracts,
      baseFiles: a.fileCount,
      headFiles: b.fileCount,
      total: b.nodes.size,
      diagnostics: [
        ...a.errors.map((d) => ({ ...d, side: 'old' })),
        ...b.errors.map((d) => ({ ...d, side: 'current' })),
      ],
    },
  };
}

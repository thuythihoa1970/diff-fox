import { difference } from './advice.mjs';
import ts from 'typescript';
import { fileDiff, ignored } from './shared.mjs';

export const isSource = (path) => /\.(?:[cm]?[jt]sx?)$/i.test(path) && !/\.d\.[cm]?ts$/i.test(path);
export { ignored };
const testFile = (path) => /(^|\/)(__tests__|tests?|spec)\/|[._-](spec|test)\.[cm]?[jt]sx?$/i.test(path);
const position = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const endPosition = (source, node) =>
  source.getLineAndCharacterOfPosition(Math.max(node.getStart(source), node.getEnd() - 1)).line + 1;
const short = (text) => text.replace(/\s+/g, ' ').slice(0, 140);

function guardSpans(node, owner, file) {
  const spans = [];
  for (let child = node, p = node.parent; p && p !== owner; child = p, p = p.parent) {
    if (ts.isIfStatement(p) && child !== p.expression) {
      spans.push([position(file, p.expression), endPosition(file, p.expression)]);
    }
    if (ts.isConditionalExpression(p) && child !== p.condition) {
      spans.push([position(file, p.condition), endPosition(file, p.condition)]);
    }
    if (
      ts.isBinaryExpression(p) &&
      p.right === child &&
      ['&&', '||', '??'].includes(p.operatorToken.getText(file))
    ) {
      spans.push([position(file, p.left), endPosition(file, p.left)]);
    }
    if (ts.isCaseClause(p)) {
      spans.push([position(file, p.expression), endPosition(file, p.expression)]);
    }
  }
  return spans.reverse();
}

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
  return { program: ts.createProgram([...input.keys()], options, host), options, host };
}

export function indexSnapshot(files) {
  const { program, options, host } = programFor(files);
  const checker = program.getTypeChecker();
  const nodes = new Map(),
    ids = new Map(),
    owners = new Map(),
    calls = [],
    callMeta = [],
    errors = [];
  const contracts = [];
  const sources = program.getSourceFiles();
  const resolvedModules = new Map();
  const wildcardAdjCache = new Map();
  const wildcardResultCache = new Map();
  let wildcardVisits = 0;

  const resolveModule = (specifier, containingFile) => {
    const key = containingFile + '\0' + specifier;
    if (resolvedModules.has(key)) return resolvedModules.get(key);
    const res = ts.resolveModuleName(specifier, containingFile, options, host)?.resolvedModule?.resolvedFileName || null;
    resolvedModules.set(key, res);
    return res;
  };

  const findModuleSpecifier = (decl) => {
    const declSf = decl?.getSourceFile?.();
    if (!declSf) return null;
    for (let p = decl; p && !ts.isSourceFile(p); p = p.parent) {
      if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier && ts.isStringLiteral(p.moduleSpecifier)) {
        return { specifier: p.moduleSpecifier.text, containingFile: declSf.fileName };
      }
    }
    return null;
  };

  const declFileNames = (symbol) => {
    const out = [];
    for (const d of symbol?.declarations || []) {
      const fn = d?.getSourceFile?.()?.fileName;
      if (fn) out.push(fn);
    }
    return out;
  };

  const wildcardTargetsFor = (fileName) => {
    if (wildcardAdjCache.has(fileName)) return wildcardAdjCache.get(fileName);
    const sf = program.getSourceFile(fileName);
    const targets = [];
    const seen = new Set();
    if (sf) {
      for (const stmt of sf.statements) {
        if (
          !ts.isExportDeclaration(stmt) ||
          stmt.exportClause ||
          !stmt.moduleSpecifier ||
          !ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          continue;
        }
        const nextFile = resolveModule(stmt.moduleSpecifier.text, fileName);
        if (nextFile && !seen.has(nextFile)) {
          seen.add(nextFile);
          targets.push(nextFile);
        }
      }
    }
    wildcardAdjCache.set(fileName, targets);
    return targets;
  };

  // Traverse `export * from '...'` barrels with forward + backward BFS in O(V + E).
  const traceWildcardBarrels = (startFileName, targetFileName) => {
    if (!startFileName || !targetFileName || startFileName === targetFileName) {
      return { ok: startFileName === targetFileName, paths: [] };
    }
    const cacheKey = startFileName + '\0' + targetFileName;
    if (wildcardResultCache.has(cacheKey)) return wildcardResultCache.get(cacheKey);

    const forwardVisited = new Set([startFileName]);
    const queue = [startFileName];
    const reverseAdj = new Map();
    let reached = false;

    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      if (u === targetFileName) continue;
      wildcardVisits++;
      for (const v of wildcardTargetsFor(u)) {
        if (!reverseAdj.has(v)) reverseAdj.set(v, []);
        reverseAdj.get(v).push(u);
        if (v === targetFileName) reached = true;
        if (!forwardVisited.has(v)) {
          forwardVisited.add(v);
          queue.push(v);
        }
      }
    }

    if (!reached) {
      const empty = { ok: false, paths: [] };
      wildcardResultCache.set(cacheKey, empty);
      return empty;
    }

    const backwardVisited = new Set([targetFileName]);
    const bQueue = [targetFileName];
    for (let i = 0; i < bQueue.length; i++) {
      const v = bQueue[i];
      wildcardVisits++;
      for (const u of reverseAdj.get(v) || []) {
        if (!backwardVisited.has(u)) {
          backwardVisited.add(u);
          bQueue.push(u);
        }
      }
    }

    const paths = [...forwardVisited].filter((f) => f !== targetFileName && backwardVisited.has(f));
    const result = { ok: true, paths };
    wildcardResultCache.set(cacheKey, result);
    return result;
  };

  const traceViaPaths = (expr, from, to) => {
    const fromPath = nodes.get(from)?.path;
    const toPath = nodes.get(to)?.path;
    const viaSet = new Set();
    const addVia = (fileName) => {
      if (!fileName || !fileName.startsWith('/')) return;
      const rel = fileName.slice(1);
      if (rel !== fromPath && rel !== toPath) viaSet.add(rel);
    };

    let sym = checker.getSymbolAtLocation(expr);
    const propChain = [];
    if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) {
      if (ts.isPropertyAccessExpression(expr)) {
        const chain = [];
        let curExpr = expr;
        while (ts.isPropertyAccessExpression(curExpr)) {
          chain.push(curExpr.name.text);
          curExpr = curExpr.expression;
          const baseSym = checker.getSymbolAtLocation(curExpr);
          if (baseSym && baseSym.flags & ts.SymbolFlags.Alias) {
            sym = baseSym;
            propChain.push(...chain.reverse());
            break;
          }
        }
      }
    }

    if (!sym || !(sym.flags & ts.SymbolFlags.Alias)) {
      return { viaPaths: [], resolved: Boolean(fromPath && toPath && fromPath === toPath) };
    }

    let cur = sym;
    let propIdx = 0;
    let resolved = true;
    const visited = new Set();
    let steps = 0;

    while (cur) {
      if (cur.flags & ts.SymbolFlags.Alias) {
        if (visited.has(cur) || steps >= 64) {
          resolved = false;
          break;
        }
        visited.add(cur);
        steps++;
        const next = checker.getImmediateAliasedSymbol(cur);
        const nextFiles = new Set(declFileNames(next));
        for (const decl of cur.declarations || []) {
          addVia(decl.getSourceFile()?.fileName);
          const modRef = findModuleSpecifier(decl);
          if (modRef) {
            const modFile = resolveModule(modRef.specifier, modRef.containingFile);
            if (!modFile) {
              resolved = false;
            } else {
              addVia(modFile);
              if (next && nextFiles.size > 0 && !nextFiles.has(modFile)) {
                let matchedWildcard = false;
                for (const nf of nextFiles) {
                  const wc = traceWildcardBarrels(modFile, nf);
                  if (wc.ok) {
                    matchedWildcard = true;
                    for (const p of wc.paths) addVia(p);
                  }
                }
                if (!matchedWildcard) resolved = false;
              }
            }
          }
        }
        if (!next) {
          resolved = false;
          break;
        }
        cur = next;
      } else if (propIdx < propChain.length) {
        const propName = propChain[propIdx++];
        let propSym = cur.exports?.get(ts.escapeLeadingUnderscores(propName));
        if (!propSym) {
          try {
            propSym = checker.getExportsOfModule(cur).find((s) => s.name === propName);
          } catch {
            propSym = undefined;
          }
        }
        if (!propSym) {
          resolved = false;
          break;
        }
        const curFiles = declFileNames(cur);
        const propFiles = declFileNames(propSym);
        for (const cf of curFiles) {
          addVia(cf);
          if (propFiles.length > 0 && !propFiles.includes(cf)) {
            let matchedWildcard = false;
            for (const pf of propFiles) {
              const wc = traceWildcardBarrels(cf, pf);
              if (wc.ok) {
                matchedWildcard = true;
                for (const p of wc.paths) addVia(p);
              }
            }
            if (!matchedWildcard) resolved = false;
          }
        }
        cur = propSym;
      } else {
        break;
      }
    }

    if (resolved) {
      const targetFile = toPath ? '/' + toPath : null;
      const reachedTarget = Boolean(
        cur &&
          (cur.declarations || []).some(
            (d) => ids.get(d) === to || (targetFile && d.getSourceFile()?.fileName === targetFile),
          ),
      );
      if (!reachedTarget) resolved = false;
    }

    return { viaPaths: [...viaSet], resolved };
  };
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
    if (moduleId) {
      nodes.get(moduleId).statementSpans = statements.map((st) => ({
        line: position(file, st),
        endLine: endPosition(file, st),
        text: st.getText(file),
      }));
    }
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
            endLine: endPosition(file, node),
            text: short(text),
            guard: guard(node, owner, file),
            guardSpans: guardSpans(node, owner, file),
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
            if (source.examples.length < 6) {
              const line = position(file, node);
              source.examples.push({
                line,
                endLine: Math.max(line, endPosition(file, expr)),
                name: short(expr.getText(file)),
              });
            }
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
        if (to && (from !== to || kind === 'call')) {
          calls.push({
            from,
            to,
            kind,
            line: position(file, node),
            endLine: endPosition(file, node),
            expr: short(expr.getText(file)),
            invocation: short(node.getText(file)),
            awaited: ts.isAwaitExpression(node.parent),
            guard: guard(node, owner, file),
            guardSpans: guardSpans(node, owner, file),
          });
          callMeta.push(traceViaPaths(expr, from, to));
        }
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
  return { nodes, calls, callMeta, errors, contracts, fileCount: sources.length, wildcardVisits };
}

function groupEdgeMeta(calls, callMeta = []) {
  const map = new Map();
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const id = JSON.stringify([call.from, call.to, call.kind]);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(callMeta[i] || { viaPaths: [], resolved: false });
  }
  return map;
}

function groupEdges(calls) {
  const map = new Map();
  for (const call of calls) {
    const id = JSON.stringify([call.from, call.to, call.kind]);
    if (!map.has(id)) map.set(id, { id, from: call.from, to: call.to, kind: call.kind, sites: [] });
    map.get(id).sites.push({
      line: call.line,
      endLine: call.endLine,
      invocation: call.invocation,
      awaited: call.awaited,
      guard: call.guard,
      guardSpans: call.guardSpans,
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
  const visibleEdges = edges.filter((e) => visible.has(e.from) && visible.has(e.to));
  const oldEdgeMeta = groupEdgeMeta(a.calls, a.callMeta);
  const currentEdgeMeta = groupEdgeMeta(b.calls, b.callMeta);

  const omittedRefsFor = (snapshot) => {
    const refs = [];
    const seen = new Set();
    for (const call of snapshot.calls) {
      if (!visible.has(call.from) || visible.has(call.to)) continue;
      const target = snapshot.nodes.get(call.to);
      if (!target) continue;
      const key = JSON.stringify([call.from, call.to, call.kind, call.line]);
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({
        from: call.from,
        to: call.to,
        kind: call.kind,
        targetPath: target.path,
        targetKind: target.kind,
        line: call.line,
      });
    }
    return refs;
  };

  const edgeSiteViaPathsFor = (metaMap, side) => {
    const entries = [];
    for (const edge of visibleEdges) {
      if (!edge[side]) continue;
      const key = JSON.stringify([edge.from, edge.to, edge.kind]);
      const siteMetas = metaMap.get(key) || [];
      entries.push({
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        sites: edge[side].map((_, siteIndex) => {
          const meta = siteMetas[siteIndex] || { viaPaths: [], resolved: false };
          return {
            siteIndex,
            viaPaths: meta.viaPaths,
            resolved: meta.resolved,
          };
        }),
      });
    }
    return entries;
  };

  return {
    schema: 1,
    metadata,
    files,
    nodes: [...visible].map((id) => indexed.get(id)),
    edges: visibleEdges,
    impacts: [...paths.values()],
    contextMeta: {
      omittedRefs: {
        old: omittedRefsFor(a),
        current: omittedRefsFor(b),
      },
      edgeSiteViaPaths: {
        old: edgeSiteViaPathsFor(oldEdgeMeta, 'old'),
        current: edgeSiteViaPathsFor(currentEdgeMeta, 'current'),
      },
    },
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

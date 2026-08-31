// userEventMigration.js — codemod for the @testing-library/user-event v13 -> v14
// migration (waitFor unwrapping, paste-without-target, modifier-key clicks,
// shift+tab, and sync-to-async fn fixups). See README.md for details.
//
// setup: npm i -g ts-morph
//
// usage:
//   cd <app> && node ../tools/userEventMigration.js [--dry]
//     Default mode, no file arguments. Sources its file list from
//     `git status` (staged + unstaged + untracked) scoped to the CURRENT
//     DIRECTORY, then keeps only the ones that look like test files per
//     TEST_FILE_PATTERNS below. This is the normal way to run it: make your
//     changes, then sweep whatever you touched. cd into the app/package
//     first — files changed elsewhere in the repo won't be picked up.
//
//   node ../tools/userEventMigration.js [--dry] file1.test.tsx file2.tsx ...
//     Explicit-file mode. Bypasses BOTH the git-status lookup and the
//     TEST_FILE_PATTERNS filter — every path you pass is processed
//     regardless of name. Use this for files that don't match any of the
//     known test-file naming conventions.
//
//   --dry
//     Preview matches/edits without writing any files.
//
// If the default mode reports 0 files despite `git status`/`git diff`
// showing changes, your test files likely don't match TEST_FILE_PATTERNS —
// pass them explicitly instead of fighting the filter.

import { execFileSync, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);

function loadTsMorph() {
  try {
    return require("ts-morph"); // local or NODE_PATH, if either happens to exist
  } catch {}
  try {
    // shell:true — npm is npm.cmd on Windows and won't resolve via execFile
    const globalRoot = execSync("npm root -g", {
      encoding: "utf8",
      shell: true,
    }).trim();
    return require(path.join(globalRoot, "ts-morph"));
  } catch {}
  console.error("ts-morph not found. install it:  npm i -g ts-morph");
  console.error(
    "(on nvm/fnm, globals are per Node version — reinstall after switching)",
  );
  process.exit(1);
}

const { Project, Node, SyntaxKind } = loadTsMorph();

const DRY = process.argv.includes("--dry");
const cwd = process.cwd();
const git = (...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

let repoRoot;
try {
  repoRoot = git("rev-parse", "--show-toplevel").trim();
} catch {
  console.error(`not a git repository: ${cwd}`);
  process.exit(1);
}

// Naming conventions accepted as "this is a test file" in default (git-sweep)
// mode. A file only needs to match one. Keep this list in sync with however
// your app(s) actually name test files — a naming convention not listed here
// silently drops the file from the default sweep (pass it explicitly instead).
const TEST_FILE_PATTERNS = [
  /\.(test|spec)\.tsx?$/,
  /\.(test|spec)\.jsx?$/,
  /(\.|_|-)?(TestJest)s?\b.*\.tsx?$/i,
];

function isTestFile(f) {
  return TEST_FILE_PATTERNS.some((re) => re.test(f));
}

function changedFiles() {
  const parts = git("status", "--porcelain=v1", "-z", "--", ".").split("\0");
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry[0] === "R" || entry[0] === "C") i++; // next chunk is the origin path
    if (entry[0] === "D" || entry[1] === "D") continue;
    out.push(path.resolve(repoRoot, entry.slice(3))); // porcelain paths are repo-root relative
  }
  return out.filter((f) => existsSync(f));
}

const argFiles = process.argv
  .slice(2)
  .filter((a) => !a.startsWith("--"))
  .map((f) => path.resolve(cwd, f));

const allChanged = argFiles.length ? [] : changedFiles();
const files = argFiles.length ? argFiles : allChanged.filter(isTestFile);

if (!files.length) {
  if (allChanged.length) {
    console.log(
      `${allChanged.length} changed file(s) under ${path.relative(repoRoot, cwd) || "."}, ` +
        `but none matched a known test-file naming pattern (see TEST_FILE_PATTERNS).`,
    );
    console.log("pass file paths explicitly to run on them anyway.");
  } else {
    console.log(
      `no changed files under ${path.relative(repoRoot, cwd) || "."}`,
    );
  }
  process.exit(0);
}

const project = new Project({
  skipAddingFilesFromTsConfig: true,
  skipFileDependencyResolution: true,
});

const isFn = (n) =>
  Node.isFunctionDeclaration(n) ||
  Node.isFunctionExpression(n) ||
  Node.isArrowFunction(n) ||
  Node.isMethodDeclaration(n);

// walk up from an expression to the statement that contains it (through
// arrow-callback bodies like `waitFor(() => ...)`), so a match nested
// inside another call can still be swapped out at the statement level.
function nearestStatement(node) {
  let n = node;
  while (n && !Node.isStatement(n)) n = n.getParent();
  return n ?? null;
}

function replaceStatementWithLines(stmt, lines) {
  const parent = stmt.getParent();
  const statements = parent.getStatements();
  const idx = statements.findIndex((s) => s === stmt);
  parent.insertStatements(idx, lines);
  stmt.remove();
}

function canReplaceStatement(stmt) {
  return !!stmt && typeof stmt.getParent().insertStatements === "function";
}

function calleeName(expr) {
  if (Node.isIdentifier(expr)) return expr.getText();
  if (Node.isPropertyAccessExpression(expr)) return expr.getName();
  return null;
}

function getUserEventBase(sf) {
  for (const imp of sf.getImportDeclarations()) {
    if (!imp.getModuleSpecifierValue().includes("user-event")) continue;
    const def = imp.getDefaultImport();
    if (def) return def.getText();
    const ns = imp.getNamespaceImport();
    if (ns) return ns.getText();
  }
  return "userEvent";
}

// ensures a persistent `userEvent.setup()` instance exists in the enclosing
// test body (needed because modifier state — e.g. a held-down ctrl key —
// lives on the Setup instance, not on the static userEvent.* shim calls),
// reusing one that's already there instead of declaring a second.
function ensureUserEventSetup(fn, userEventBase) {
  if (!fn) return null;
  const body = fn.getBody();
  if (!Node.isBlock(body)) return null;

  for (const s of body.getStatements()) {
    if (!Node.isVariableStatement(s)) continue;
    for (const decl of s.getDeclarationList().getDeclarations()) {
      const init = decl.getInitializer();
      if (
        init &&
        Node.isCallExpression(init) &&
        calleeName(init.getExpression()) === "setup"
      ) {
        return decl.getName();
      }
    }
  }

  body.insertStatements(
    0,
    `const user = ${userEventBase}.setup({ advanceTimers: jest.advanceTimersByTime, delay: null });`,
  );
  return "user";
}

const MODIFIER_KEYS = {
  ctrlKey: "ControlLeft",
  altKey: "AltLeft",
  shiftKey: "ShiftLeft",
  metaKey: "MetaLeft",
};

// userEvent.click(el, { ctrlKey: true }) -> hold/click/release via a
// persistent `user` instance, since v14 dropped modifier options on click.
function fixModifierClicks(sf, userEventBase) {
  let total = 0;
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (call.wasForgotten()) continue;
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    if (callee.getName() !== "click") continue;

    const args = call.getArguments();
    if (args.length !== 2 || !Node.isObjectLiteralExpression(args[1])) continue;

    const holds = [];
    for (const prop of args[1].getProperties()) {
      if (!Node.isPropertyAssignment(prop)) continue;
      const key = MODIFIER_KEYS[prop.getName()];
      if (!key) continue;
      const init = prop.getInitializer();
      if (init && init.getKind() === SyntaxKind.TrueKeyword) holds.push(key);
    }
    if (!holds.length) continue;

    const stmt = nearestStatement(call);
    if (!canReplaceStatement(stmt)) {
      console.warn(
        `  ! skip modifier-click at ${sf.getFilePath()}:${call.getStartLineNumber()} (unsupported shape, fix manually)`,
      );
      continue;
    }

    const userVar = ensureUserEventSetup(call.getFirstAncestor(isFn), userEventBase);
    if (!userVar) {
      console.warn(
        `  ! skip modifier-click at ${sf.getFilePath()}:${call.getStartLineNumber()} (no block-bodied test fn to host setup(), fix manually)`,
      );
      continue;
    }

    const elText = args[0].getText();
    const openTags = holds.map((k) => `[${k}>]`).join("");
    const closeTags = [...holds].reverse().map((k) => `[/${k}]`).join("");

    replaceStatementWithLines(stmt, [
      `await ${userVar}.keyboard("${openTags}");`,
      `await ${userVar}.click(${elText});`,
      `await ${userVar}.keyboard("${closeTags}");`,
    ]);
    total++;
  }
  return total;
}

// userEvent.paste(el, ...rest) -> paste no longer takes a target element,
// it pastes into whatever's focused. Split into a click (to focus) + paste.
// Handles a `waitFor(() => userEvent.paste(...))` wrapper too — the whole
// point of that wrapper goes away once paste isn't racing a target lookup.
function fixPasteCalls(sf) {
  let total = 0;
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (call.wasForgotten()) continue;
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    if (callee.getName() !== "paste") continue;

    const args = call.getArguments();
    if (!args.length) continue;

    const stmt = nearestStatement(call);
    if (!canReplaceStatement(stmt)) {
      console.warn(
        `  ! skip paste at ${sf.getFilePath()}:${call.getStartLineNumber()} (unsupported shape, fix manually)`,
      );
      continue;
    }

    const base = callee.getExpression().getText();
    const elText = args[0].getText();
    const restText = args
      .slice(1)
      .map((a) => a.getText())
      .join(", ");

    replaceStatementWithLines(stmt, [
      `await ${base}.click(${elText});`,
      `await ${base}.paste(${restText});`,
    ]);
    total++;
  }
  return total;
}

// userEvent.keyboard('{shift}{tab}') no longer moves focus backwards
// reliably — v14 wants the dedicated tab({ shift: true }) helper instead.
function fixShiftTab(sf) {
  let total = 0;
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (call.wasForgotten()) continue;
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    if (callee.getName() !== "keyboard") continue;

    const args = call.getArguments();
    if (args.length !== 1 || !Node.isStringLiteral(args[0])) continue;

    const raw = args[0].getLiteralText();
    const tokens = raw.match(/\{[^}]*\}/g);
    if (!tokens || tokens.join("") !== raw) continue;
    const kinds = tokens.map((t) => t.slice(1, -1).toLowerCase());
    if (!kinds.every((k) => k === "shift" || k === "tab")) continue;
    if (!kinds.includes("shift") || !kinds.includes("tab")) continue;

    const awaitParent = call.getParentIfKind(SyntaxKind.AwaitExpression);
    const target = awaitParent ?? call;
    if (!Node.isExpressionStatement(target.getParent())) {
      console.warn(
        `  ! skip shift-tab at ${sf.getFilePath()}:${call.getStartLineNumber()} (not a bare statement, fix manually)`,
      );
      continue;
    }

    const base = callee.getExpression().getText();
    target.replaceWithText(`await ${base}.tab({ shift: true })`);
    total++;
  }
  return total;
}

// await waitFor(() => expect(getByX(...)).toBe(...)) is redundant when the
// callback is fully synchronous — getBy* queries don't need retrying, so
// unwrap the callback's statements in place. A findBy* query inside expect()
// is the async version of the same mistake: rather than retry the whole
// assertion, await the query itself — expect(await findByX(...)).toBe(...).
function fixRedundantWaitFor(sf) {
  let total = 0;
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (call.wasForgotten()) continue;
    if (calleeName(call.getExpression()) !== "waitFor") continue;

    const [cb] = call.getArguments();
    if (!cb || !Node.isArrowFunction(cb) || cb.isAsync()) continue;
    if (cb.getParameters().length) continue;
    if (cb.getDescendantsOfKind(SyntaxKind.AwaitExpression).length) continue;

    const expectCalls = cb
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((c) => calleeName(c.getExpression()) === "expect");

    let matched = false;
    for (const ex of expectCalls) {
      const [arg] = ex.getArguments();
      if (!arg || !Node.isCallExpression(arg)) continue;
      const name = calleeName(arg.getExpression()) ?? "";
      if (/^getBy/.test(name)) {
        matched = true;
      } else if (/^findBy/.test(name)) {
        matched = true;
        arg.replaceWithText(`await ${arg.getText()}`);
      }
    }
    if (!matched) continue;

    const stmt = nearestStatement(call);
    if (!canReplaceStatement(stmt)) {
      console.warn(
        `  ! skip redundant waitFor at ${sf.getFilePath()}:${call.getStartLineNumber()} (unsupported shape, fix manually)`,
      );
      continue;
    }

    const body = cb.getBody();
    const innerLines = Node.isBlock(body)
      ? body.getStatements().map((s) => s.getText())
      : [`${body.getText()};`];

    replaceStatementWithLines(stmt, innerLines);
    total++;
  }
  return total;
}

function fixFile(sf) {
  let total = 0;
  for (;;) {
    const targets = new Set();

    for (const aw of sf.getDescendantsOfKind(SyntaxKind.AwaitExpression)) {
      const fn = aw.getFirstAncestor(isFn);
      if (fn && !fn.isAsync()) targets.add(fn);
    }
    for (const fo of sf.getDescendantsOfKind(SyntaxKind.ForOfStatement)) {
      if (!fo.getAwaitKeyword()) continue;
      const fn = fo.getFirstAncestor(isFn);
      if (fn && !fn.isAsync()) targets.add(fn);
    }

    if (!targets.size) return total;

    // back to front: edits don't shift positions of nodes still queued
    for (const fn of [...targets].sort((a, b) => b.getStart() - a.getStart())) {
      if (fn.wasForgotten()) continue;
      fn.setIsAsync(true);
      total++;
    }
  }
}

let touched = 0;
for (const file of files) {
  const sf = project.addSourceFileAtPath(file);
  const userEventBase = getUserEventBase(sf);

  const waitForFixes = fixRedundantWaitFor(sf);
  const pasteFixes = fixPasteCalls(sf);
  const clickFixes = fixModifierClicks(sf, userEventBase);
  const tabFixes = fixShiftTab(sf);
  const asyncFixes = fixFile(sf);

  const fixes = waitForFixes + pasteFixes + clickFixes + tabFixes + asyncFixes;
  if (fixes) {
    touched++;
    console.log(
      `${String(fixes).padStart(3)}  ${path.relative(cwd, file)}` +
        `  (waitFor:${waitForFixes} paste:${pasteFixes} click:${clickFixes} tab:${tabFixes} async:${asyncFixes})`,
    );
    if (!DRY) sf.saveSync();
  }
  project.removeSourceFile(sf);
}

console.log(
  `${DRY ? "[dry] " : ""}${touched} of ${files.length} file(s) changed`,
);

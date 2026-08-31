# codemods

## userEventMigration.js

Codemod for the `@testing-library/user-event` v13 → v14 migration. It rewrites five patterns automatically:

- `await waitFor(() => expect(getByX(...)).toBe(...))` → unwrapped, since sync `getBy*` queries don't need retrying (and `findBy*` inside `expect()` gets `await`ed directly instead).
- `userEvent.paste(el, ...)` → `click(el)` + `paste(...)`, since paste no longer takes a target element.
- `userEvent.click(el, { ctrlKey: true })` (and other modifier keys) → hold/click/release via a persistent `user = userEvent.setup()` instance, since v14 dropped modifier options on `click`.
- `userEvent.keyboard('{shift}{tab}')` → `userEvent.tab({ shift: true })`.
- Any function that gained an `await` from the above fixes gets `async` added if it wasn't already.

### Setup

```
npm i -g ts-morph
```

(nvm/fnm users: globals are per Node version — reinstall after switching.)

### Usage

**Default — no file arguments:**

```
cd <app> && node ../tools/userEventMigration.js [--dry]
```

Sources its file list from `git status` (staged + unstaged + untracked), **scoped to the current directory** — cd into the app/package you're migrating first, or changes elsewhere in the repo won't be seen. From that list it keeps only files matching one of `TEST_FILE_PATTERNS` in the script.

This is the intended day-to-day usage: make whatever manual changes you're already making, then run the codemod with no arguments to sweep the files you touched.

**Explicit files:**

```
node ../tools/userEventMigration.js [--dry] path/to/File.test.tsx [more files...]
```

Bypasses both the git-status lookup and the `TEST_FILE_PATTERNS` filter — every path you pass is processed regardless of its name. Use this when a file doesn't match any of the known test-file naming conventions.

**`--dry`**: preview matches/edits without writing.

### If default mode finds 0 files

`git status`/`git diff` showing changes but the sweep reporting 0 files almost always means the changed file(s) don't match `TEST_FILE_PATTERNS`. The script will tell you how many changed files it saw vs. how many matched. Either:

- add the missing naming convention to `TEST_FILE_PATTERNS`, or
- pass the file(s) explicitly (see above) to skip the filter for that run.

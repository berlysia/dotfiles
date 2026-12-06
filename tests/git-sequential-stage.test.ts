// Unit tests for the patch side of git-sequential-stage (no git started).
// The git side is in tests/heavy/git-sequential-stage.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPatch,
  countHunks,
  type IndexState,
  parsePatch,
  parseSpec,
  selectHunks,
  SpecError,
  unquoteCPath,
} from "../home/dot_local/share/git-sequential-stage/patch.ts";

const TWO_HUNKS = `diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,4 +1,4 @@
 1
-2
+two
 3
 4
@@ -20,3 +20,3 @@
 20
-21
+twentyone
 22
`;

const RENAME = `diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
index 1111111..2222222 100644
--- a/old.txt
+++ b/new.txt
@@ -1,3 +1,3 @@
-a
+A
 b
 c
@@ -30,3 +30,3 @@
 x
 y
-z
+Z
`;

const OTHERS = `diff --git a/new file.txt b/new file.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new file.txt
@@ -0,0 +1 @@
+hello
\\ No newline at end of file
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 4444444..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/img.png b/img.png
index 5555555..6666666 100644
Binary files a/img.png and b/img.png differ
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
diff --git a/p.txt b/q.txt
similarity index 100%
rename from p.txt
rename to q.txt
diff --git "a/caf\\303\\251:1.txt" "b/caf\\303\\251:1.txt"
index 7777777..8888888 100644
--- "a/caf\\303\\251:1.txt"
+++ "b/caf\\303\\251:1.txt"
@@ -1 +1 @@
-x
+y
`;

const emptyIndex: IndexState = { modeOf: () => null };
const indexWith = (modes: Record<string, string>): IndexState => ({
  modeOf: (path) => modes[path] ?? null,
});

test("count-hunks numbers text hunks and marks binary and hunk-less changes with *", () => {
  assert.deepEqual(countHunks(parsePatch(TWO_HUNKS + OTHERS)), [
    "café:1.txt: 1",
    "f.txt: 2",
    "gone.txt: 1",
    "img.png: *",
    "new file.txt: 1",
    "q.txt: *",
    "run.sh: *",
  ]);
});

test("parsePatch reads paths, modes and the no-newline marker", () => {
  const files = parsePatch(OTHERS);
  const added = files[0];
  assert.equal(added?.isNew, true);
  assert.equal(added?.newPath, "new file.txt");
  assert.deepEqual(added?.hunks[0]?.lines, [
    "+hello",
    "\\ No newline at end of file",
  ]);
  assert.equal(files[1]?.isDeleted, true);
  assert.equal(files[1]?.oldPath, "gone.txt");
  assert.equal(files[2]?.isBinary, true);
  assert.equal(files[3]?.newMode, "100755");
  assert.equal(files[4]?.isRename, true);
  assert.deepEqual([files[4]?.oldPath, files[4]?.newPath], ["p.txt", "q.txt"]);
});

test("a context line whose leading space was stripped still counts", () => {
  const files = parsePatch(TWO_HUNKS.replace("\n 3\n", "\n\n"));
  assert.equal(files[0]?.hunks.length, 2);
  assert.equal(files[0]?.hunks[0]?.lines[3], "");
});

test("a hunk shorter than its header is rejected", () => {
  assert.throws(() => parsePatch(TWO_HUNKS.replace(" 22\n", "")), SpecError);
});

test("unquoteCPath decodes octal UTF-8 bytes and escapes", () => {
  assert.equal(unquoteCPath('"caf\\303\\251"'), "café");
  assert.equal(unquoteCPath('"a\\tb\\"c"'), 'a\tb"c');
  assert.equal(unquoteCPath("plain"), "plain");
});

test("parseSpec splits at the last colon and accepts * or 1-based numbers", () => {
  assert.deepEqual(parseSpec("a:b.txt:1,3"), {
    path: "a:b.txt",
    hunks: [1, 3],
  });
  assert.deepEqual(parseSpec("x:*"), { path: "x", hunks: "all" });
  for (const bad of ["x", ":1", "x:", "x:0", "x:1,,2", "x:a", "x:-1"]) {
    assert.throws(() => parseSpec(bad), SpecError, bad);
  }
});

test("selectHunks merges specs per file and sorts hunks", () => {
  const files = parsePatch(TWO_HUNKS + OTHERS);
  const sel = selectHunks(files, ["f.txt:2", "img.png:*", "f.txt:1"]);
  assert.deepEqual(
    sel.map((s) => [s.file.newPath, s.hunks]),
    [
      ["f.txt", [0, 1]],
      ["img.png", "all"],
    ],
  );
});

test("selectHunks finds a renamed file by either path", () => {
  const files = parsePatch(RENAME);
  assert.equal(selectHunks(files, ["old.txt:1"])[0]?.file.newPath, "new.txt");
  assert.equal(selectHunks(files, ["new.txt:2"])[0]?.file.newPath, "new.txt");
});

test("selectHunks rejects bad specs", () => {
  const files = parsePatch(TWO_HUNKS + OTHERS);
  const cases: [string[], RegExp][] = [
    [["f.txt:3"], /has 2 hunk\(s\); 3 is out of range/],
    [["f.txt:1,1"], /given more than once/],
    [["f.txt:1", "f.txt:*"], /given more than once/],
    [["f.txt:*", "f.txt:1"], /given more than once/],
    [["nope.txt:1"], /not in the patch/],
    [["img.png:1"], /no text hunks; use "img.png:\*"/],
    [["run.sh:1"], /no text hunks/],
  ];
  for (const [specs, message] of cases) {
    assert.throws(() => selectHunks(files, specs), message, specs.join(" "));
  }
});

test("buildPatch keeps the original header for a plain modification", () => {
  const file = parsePatch(TWO_HUNKS)[0];
  assert.ok(file);
  const patch = buildPatch(
    file,
    [file.hunks[1]!],
    indexWith({ "f.txt": "100644" }),
  );
  assert.equal(
    patch,
    `diff --git a/f.txt b/f.txt
--- a/f.txt
+++ b/f.txt
@@ -20,3 +20,3 @@
 20
-21
+twentyone
 22
`,
  );
});

test("buildPatch uses the rename header only while the rename is not in the index", () => {
  const file = parsePatch(RENAME)[0];
  assert.ok(file);
  const pending = buildPatch(
    file,
    [file.hunks[1]!],
    indexWith({ "old.txt": "100644" }),
  );
  assert.match(pending, /^rename from old\.txt$/m);
  const done = buildPatch(
    file,
    [file.hunks[0]!],
    indexWith({ "new.txt": "100644" }),
  );
  assert.doesNotMatch(done, /rename/);
  assert.match(
    done,
    /^diff --git a\/new\.txt b\/new\.txt\n--- a\/new\.txt\n\+\+\+ b\/new\.txt$/m,
  );
});

test("buildPatch adds mode lines only while the index mode differs", () => {
  const patch = `diff --git a/s.sh b/s.sh
old mode 100644
new mode 100755
index 1111111..2222222
--- a/s.sh
+++ b/s.sh
@@ -1 +1 @@
-a
+b
`;
  const file = parsePatch(patch)[0];
  assert.ok(file);
  const first = buildPatch(file, file.hunks, indexWith({ "s.sh": "100644" }));
  assert.match(first, /^old mode 100644\nnew mode 100755$/m);
  const later = buildPatch(file, file.hunks, indexWith({ "s.sh": "100755" }));
  assert.doesNotMatch(later, /mode/);
});

test("buildPatch keeps quoted paths quoted", () => {
  const file = parsePatch(OTHERS)[5];
  assert.ok(file);
  const patch = buildPatch(
    file,
    file.hunks,
    indexWith({ "café:1.txt": "100644" }),
  );
  assert.match(patch, /^--- "a\/caf\\303\\251:1\.txt"$/m);
  assert.match(
    patch,
    /^diff --git "a\/caf\\303\\251:1\.txt" "b\/caf\\303\\251:1\.txt"$/m,
  );
});

test("buildPatch keeps new and deleted file headers", () => {
  const [added, gone] = parsePatch(OTHERS);
  assert.ok(added && gone);
  assert.match(
    buildPatch(added, added.hunks, emptyIndex),
    /^new file mode 100644$/m,
  );
  assert.match(
    buildPatch(gone, gone.hunks, indexWith({ "gone.txt": "100644" })),
    /^deleted file mode 100644$/m,
  );
});

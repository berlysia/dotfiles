import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const repo = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(repo, file), "utf8");

test(
  "post-merge status and apply include the new UniDic archive",
  {
    skip: spawnSync("chezmoi", ["--version"]).status !== 0 && "needs chezmoi",
  },
  (t) => {
    const rule = read(".skills/chezmoi-operations/SKILL.md")
      .split("\n")
      .find((line) => line.includes("通常のマージ後配備"));
    assert.ok(rule);
    function args(command) {
      const quoted = rule
        .split("`")
        .find((s) => new RegExp(`^(?:chezmoi )?${command}( |$)`).test(s));
      assert.ok(quoted);
      assert.match(
        quoted,
        /^(?:chezmoi )?(status|apply)( --exclude externals)?$/,
      );
      return quoted.replace(/^chezmoi /, "").split(" ");
    }
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "unidic-apply-")),
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const src = path.join(root, "src");
    const dst = path.join(root, "home");
    const config = path.join(src, "dot_config/japanese-check");
    const data = path.join(src, ".chezmoidata");
    const dict = path.join(root, "lindera-unidic");
    for (const dir of [dst, config, data, dict])
      fs.mkdirSync(dir, { recursive: true });
    const section = read("home/.chezmoiexternal.toml.tmpl").match(
      /^\["\.config\/japanese-check\/unidic"\][\s\S]*?(?=^\{\{ end \}\})/m,
    );
    assert.ok(section);
    fs.writeFileSync(
      path.join(src, ".chezmoiexternal.toml.tmpl"),
      section[0].replace(
        /^url = .+$/m,
        `url = "${pathToFileURL(root)}/{{ .japanese_check.dictionary.version }}.tar"`,
      ),
    );
    function pin(version) {
      fs.writeFileSync(
        path.join(config, "package.json"),
        JSON.stringify({ dependencies: { lindera: version } }),
      );
      fs.writeFileSync(
        path.join(dict, "metadata.json"),
        JSON.stringify({ lindera_version: version }),
      );
      fs.writeFileSync(
        path.join(checker, "cli.ts"),
        `
        import fs from "node:fs";
        const runtime = process.env.JAPANESE_CHECK_RUNTIME_DIR || process.env.HOME+"/.config/japanese-check";
        const metadata=JSON.parse(fs.readFileSync(runtime+"/unidic/metadata.json","utf8"));
        if(metadata.lindera_version !== "${version}") throw Error("dictionary mismatch");
        if(process.env.INTERRUPT && runtime.includes("/release.")) {
          console.error("interrupt before promotion");
          process.kill(process.ppid, "SIGTERM");
        }
        console.log("${version}");
      `,
      );
      const archive = path.join(root, `${version}.tar`);
      execFileSync("tar", ["-cf", archive, "-C", root, "lindera-unidic"]);
      const sha256 = createHash("sha256")
        .update(fs.readFileSync(archive))
        .digest("hex");
      fs.writeFileSync(
        path.join(data, "japanese_check.json"),
        JSON.stringify({ japanese_check: { dictionary: { version, sha256 } } }),
      );
    }
    const cm = (...argv) =>
      execFileSync(
        "chezmoi",
        [
          "-S",
          src,
          "-D",
          dst,
          "-c",
          path.join(root, "config.toml"),
          "--cache",
          path.join(root, "cache"),
          "--persistent-state",
          path.join(root, "state.db"),
          ...argv,
        ],
        { env, encoding: "utf8", stdio: "pipe" },
      );
    const installed = (file) =>
      JSON.parse(
        fs.readFileSync(path.join(dst, ".config/japanese-check", file), "utf8"),
      );
    const bin = path.join(root, "bin");
    const checker = path.join(src, "dot_local/share/japanese-check");
    const scripts = path.join(src, ".chezmoiscripts");
    const templates = path.join(src, ".chezmoitemplates");
    for (const dir of [
      bin,
      checker,
      scripts,
      templates,
      path.join(src, "dot_local/bin"),
      path.join(dst, ".config/japanese-check/node_modules"),
    ])
      fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(bin, "mise"), "#!/bin/sh\ncommand -v node\n", {
      mode: 0o755,
    });
    const env = {
      HOME: dst,
      INTERRUPT: "",
      PATH: `${bin}:${process.env.PATH}`,
    };
    for (const file of [
      "dot_local/bin/executable_japanese-check",
      ".chezmoitemplates/script-path.sh",
    ])
      fs.copyFileSync(path.join(repo, "home", file), path.join(src, file));
    const activate =
      ".chezmoiscripts/run_after_11-activate-japanese-check.sh.tmpl";

    fs.copyFileSync(
      path.join(repo, "home", activate),
      path.join(src, activate),
    );
    const run = () =>
      execFileSync(
        path.join(dst, ".local/bin/japanese-check"),
        ["check", "sample.md"],
        { env, encoding: "utf8", stdio: "pipe" },
      ).trim();
    pin("7.3.0");
    cm("apply");
    assert.equal(run(), "7.3.0");
    pin("7.4.0");
    cm("apply", path.join(dst, ".local/share/japanese-check/cli.ts"));
    assert.equal(run(), "7.3.0");
    assert.throws(
      () => cm("apply", "--exclude", "externals"),
      /dictionary mismatch/,
    );
    assert.equal(run(), "7.3.0");
    const status = cm(...args("status"));
    env.INTERRUPT = "1";
    assert.throws(() => cm("apply"), /interrupt before promotion/);
    env.INTERRUPT = "";
    assert.equal(installed("unidic/metadata.json").lindera_version, "7.4.0");
    assert.equal(run(), "7.3.0");
    cm(...args("apply"));
    assert.equal(installed("package.json").dependencies.lindera, "7.4.0");
    assert.equal(installed("unidic/metadata.json").lindera_version, "7.4.0");
    assert.equal(run(), "7.4.0");
    assert.match(status, /unidic\/metadata\.json/);
  },
);

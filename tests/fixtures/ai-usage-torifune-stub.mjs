// Stand-in for the torifune client in ai-usage tests. It never touches the
// network or a real profile: TORIFUNE_CONFIG points at a JSON file that names
// a script (scripted outputs per subcommand) and a log (what was called).
import {
  appendFileSync,
  chmodSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

const profile = JSON.parse(readFileSync(process.env.TORIFUNE_CONFIG, "utf8"));
const script = JSON.parse(readFileSync(profile.script, "utf8"));
const args = process.argv.slice(2);
const key =
  args[0] === "session"
    ? `session ${args[1]}`
    : args[0] === "inbox" && args.includes("--unassigned")
      ? "inbox --unassigned"
      : args[0];
const step = script.steps?.[key] ?? {};

const torifuneEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.startsWith("TORIFUNE_")),
);
appendFileSync(
  profile.log,
  `${JSON.stringify({ key, args, env: torifuneEnv, envNames: Object.keys(process.env) })}\n`,
);

if (step.touchStore && process.env.TORIFUNE_SESSIONS_STATE) {
  writeFileSync(process.env.TORIFUNE_SESSIONS_STATE, "{}\n");
  chmodSync(process.env.TORIFUNE_SESSIONS_STATE, 0o644);
}
if (step.delayMs) await new Promise((done) => setTimeout(done, step.delayMs));
if (step.stderr) process.stderr.write(step.stderr);
if (step.stdout) process.stdout.write(step.stdout);
process.exitCode = step.code ?? 0;

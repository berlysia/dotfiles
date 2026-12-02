// Stand-in for `agy` in ai-usage tests. It never touches the network or a real
// profile. argv[2] is a JSON config file (the test's wrapper script passes it
// ahead of agy's own arguments); the stub logs what it was started with and
// then behaves as the config says.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const args = process.argv.slice(3);

let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // A closed or absent stdin is the expected case.
}
appendFileSync(
  config.log,
  `${JSON.stringify({
    args,
    cwd: process.cwd(),
    pid: process.pid,
    stdin,
    envNames: Object.keys(process.env),
  })}\n`,
);

if (config.grandchildPidFile) {
  // A same-group descendant: it must die together with the stub.
  const grandchild = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { stdio: "ignore" },
  );
  grandchild.unref();
  writeFileSync(config.grandchildPidFile, String(grandchild.pid));
}
if (config.stderr) process.stderr.write(config.stderr);

const emit = () => {
  if (config.bytes) process.stdout.write("x".repeat(config.bytes));
  if (config.raw !== undefined) process.stdout.write(config.raw);
  if (config.payload !== undefined)
    process.stdout.write(`${JSON.stringify(config.payload)}\n`);
};

if (config.delayMs)
  await new Promise((done) => setTimeout(done, config.delayMs));
emit();
if (config.hang) await new Promise(() => setInterval(() => {}, 1000));
process.exitCode = config.code ?? 0;

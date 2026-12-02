// The command names that messages tell the user to run, in one place, so a
// rename touches only this file (the tools are `keys gh` subcommands).
export const CMD = {
  unlockMine: "keys gh unlock mine",
  unlockMineManual: "keys gh unlock mine --manual",
  unlockOrg: "keys gh unlock org",
  loginOrg: "keys gh login-org",
  lock: "keys gh lock",
} as const;

// Names that older releases wrote into state (the refresh-pending marker).
const RENAMED: Record<string, string> = {
  "gh-auth-login-org": CMD.loginOrg,
  "gh-unlock-org": CMD.unlockOrg,
  "ghtkn-unlock": CMD.unlockMine,
  // The human command `ghk` became `keys gh`; markers written before that
  // still name it. Exact matches only: the name comes from a state file.
  "ghk unlock mine": CMD.unlockMine,
  "ghk unlock mine --manual": CMD.unlockMineManual,
  "ghk unlock org": CMD.unlockOrg,
  "ghk login-org": CMD.loginOrg,
  "ghk lock": CMD.lock,
};

export function currentCommand(command: string): string {
  return RENAMED[command] ?? command;
}

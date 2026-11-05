// The command names that messages tell the user to run, in one place, so a
// rename touches only this file (plan-5: the tools became `ghk` subcommands).
export const CMD = {
  unlockMine: "ghk unlock mine",
  unlockMineManual: "ghk unlock mine --manual",
  unlockOrg: "ghk unlock org",
  loginOrg: "ghk login-org",
  lock: "ghk lock",
} as const;

// Names that older releases wrote into state (the refresh-pending marker).
const RENAMED: Record<string, string> = {
  "gh-auth-login-org": CMD.loginOrg,
  "gh-unlock-org": CMD.unlockOrg,
  "ghtkn-unlock": CMD.unlockMine,
};

export function currentCommand(command: string): string {
  return RENAMED[command] ?? command;
}

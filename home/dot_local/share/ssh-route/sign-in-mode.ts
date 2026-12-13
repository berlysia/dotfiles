import { chooseSignIn } from "../gh-auth/lib/sign-in.ts";
import { HOST_PLATFORM } from "./lib/host.ts";

// Prints one word for git-ssh-route: "app" when 1Password's own agent answers
// for a person at this Mac's screen, "terminal" otherwise. Every doubt is
// "terminal", including a launchd domain file that cannot be read, because the
// fixed agent never opens a window the person cannot reach; a Mac that is not
// a server ("default") keeps its 1Password agent, which is "app".
export type SignInMode = "app" | "terminal";

export function signInMode(
  choose: () => string = () => chooseSignIn(HOST_PLATFORM, process.env),
): SignInMode {
  try {
    const signIn = choose();
    return signIn === "terminal" ? "terminal" : "app";
  } catch {
    return "terminal";
  }
}

if (import.meta.main) {
  process.stdout.write(`${signInMode()}\n`);
}

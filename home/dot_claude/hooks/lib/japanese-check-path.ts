// Resolve from the installed hook or the checkout, independent of cwd and HOME.
export function japaneseCheckModule(file: string): string {
  const claudeDir = new URL("../../", import.meta.url);
  const localDir = claudeDir.pathname.endsWith("/dot_claude/")
    ? "dot_local"
    : ".local";
  return new URL(`../${localDir}/share/japanese-check/${file}`, claudeDir).href;
}

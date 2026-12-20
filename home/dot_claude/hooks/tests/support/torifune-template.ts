/**
 * The hook and MCP JSON templates are plain JSON apart from `{{ .chezmoi.homeDir }}` and one
 * `{{ includeTemplate "torifune-…" . }}` action, which adds the torifune device entries on
 * machines that run its daemon (tests/torifune-device-chezmoi.test.mjs renders them). Tests that
 * read a template as JSON drop that action first.
 */
export function withoutTorifune(template: string): string {
  return template.replaceAll(
    /\{\{ includeTemplate "torifune-[a-z-]+" \. \}\}/g,
    "",
  );
}

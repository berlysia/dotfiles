# Skill auto-approve checklist

`[x]` の行は `Skill(<name>)` として `settings.json` の `permissions.allow` へ反映される（次回の `chezmoi apply` で適用）。
未チェックとする理由は `— ` の後に記載する。自作スキルは本ファイルに記載される前から許可される。
`private-skills` 由来はここには記載せず、常に許可される。
`apply` は未掲載スキルを追記するのみで、既存行は削除しない。

## Self-made

- [x] adr-migrate
- [x] adr-session
- [x] agent-vm
- [x] analyze-structure
- [x] apply-harness-practices
- [x] bugfix
- [x] chezmoi-operations
- [x] clarify
- [x] claude-action-bootstrap
- [x] code-metrics
- [x] cognitive-rhythm-writing
- [x] commit
- [x] create-pr
- [x] create-worktree
- [x] decision-quality-review
- [x] decompose
- [x] docs-audit
- [x] document-workflow-reference
- [x] dotfiles-feedback
- [x] execute-plan
- [x] external-skill-intake
- [x] formal-check
- [x] gemini-polish
- [x] git-safety
- [x] github-pr-ci
- [x] hook-cli-development
- [x] imozuru
- [x] intent-alignment-triage
- [x] issue-pr
- [x] japanese-tech-writing
- [x] koncise
- [x] learnings
- [x] logic-validation
- [x] mod-development
- [x] optimize-claude-md
- [x] orchestrator
- [x] pr-description
- [x] react-hooks
- [x] record-learnings
- [x] refine-skill
- [x] renovate-github-action-guide
- [x] scope-guard
- [x] self-review
- [x] semantic-commit
- [x] session-memo
- [x] setup-claude-skills-for-web
- [x] shell-scripting
- [x] tanteki
- [x] task-enrich
- [x] task-handoff
- [x] test-design
- [x] update-auto-approve
- [x] update-docs
- [x] verify-doc
- [x] visual-eli
- [x] visualize
- [x] commit-standards
- [x] context-md
- [x] debugging
- [x] defect-triage
- [x] delivery-policy
- [x] document-workflow-operator
- [x] model-offloading
- [x] disk-cleanup
- [x] typescript-new-project
- [x] figure-routing
- [x] japanese-check
- [x] agent-board
- [x] casm
- [x] agent-knowledge
- [x] self-memory

## External

- [x] apm-usage
- [x] ast-grep-practice
- [x] difit-review
- [x] doc-coauthoring
- [x] docx
- [x] empirical-prompt-tuning
- [x] explainer
- [x] explainer-book
- [x] first-reader
- [x] formal-methods-drift-guard
- [x] formal-methods-reconciler
- [x] frontend-design
- [x] pdf
- [x] pptx
- [x] react-best-practices
- [x] shiori-adopt
- [x] shiori-guide
- [x] shiori-triage
- [x] shiori-workflow
- [x] skill-creator
- [x] ui-skills
- [x] web-design-guidelines
- [x] webapp-testing
- [x] xlsx
- [x] stop-describing-ui
- [x] usage-budget
- [x] chrome-extensions
- [x] modern-web-guidance
- [x] visual-explainer
- [x] figure-docs
- [x] socratic-tutor
- [x] mutator
- [x] mutation-test-loop
- [x] yomiyasu — allowed-tools: Bash(python3 ${CLAUDE_SKILL_DIR}/scripts/yomiyasu_lint.py *) Bash(python3 ${CLAU
- [x] no-prose
- [x] principle-encode-lessons-in-structure
- [x] poteto-mode

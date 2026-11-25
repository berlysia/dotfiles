# 既存 ADR の外部の事実と選択を仕分ける

ADR-0001〜0094 の外部の事実の仕分けは済み、索引 `docs/adr-facts.md` にある。Claude の `home/dot_claude/rules/adr.md` と Codex の `home/dot_codex/AGENTS.md` は、同じ読み方でこの索引を指す。残るのは次の 1 つである。

## 外部の事実を契約の台帳の前提に寄せるか

外部の事実を、索引でなく契約の台帳（`home/dot_claude/hooks/tests/CONTRACTS.md`）の領域ごとの前提として 1 行で持つかを決める。台帳の領域は今 DW だけで、DW に関係しない ADR（chezmoi、ssh、agent-learnings など）の事実を受ける場所が無い。そのため索引を先に作った。

### 始める条件

台帳の領域が DW の外に広がり、索引と台帳の両方に同じ事実が載り始めたら、この決定を始める。

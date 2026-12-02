------------------------- MODULE ApprovalStaleRewrite -------------------------
\* The CURRENT implementation: the Approval-line rewrite takes no lock. It
\* re-reads the document just before the rename and gives up on a mismatch,
\* so only a write that lands between that re-read and the rename is lost.
\*
\* Every action below is one syscall of
\*   home/dot_claude/hooks/lib/workflow-approval-record.ts
\* as driven by home/dot_claude/hooks/implementations/approval-recorder.ts.
\* Actor "a" is the recorder. One document is modeled (spec.md), so the
\* plan-N.md "approved against this spec.md" binding (workflow-approval-record.ts:118-123)
\* is out of the model.
\*
\* Actor "b" is a second writer of the same workflow document: another
\* session's model writing it with Edit/Write, or
\*   workflow-cli stamp --wf-dir <dir>   home/dot_claude/hooks/cli/workflow.ts:1335
\*   workflow-cli round --wf-dir <dir>   home/dot_claude/hooks/cli/workflow.ts:943
\*   workflow-cli triage --wf-dir <dir>  home/dot_claude/hooks/cli/workflow.ts:1817
\* Both routes can write the document: every *.md under the wfDir is exempt
\* from the gate (classifyExemption in home/dot_claude/hooks/lib/workflow-gate.ts), and
\* --wf-dir / DOCUMENT_WORKFLOW_DIR let a session target another session's
\* workflow dir (home/dot_claude/hooks/lib/workflow-resolve.ts:118-142,
\* home/dot_claude/hooks/cli/workflow.ts:392).
\*
\* Document state, abstracted to what the hash and the gate see:
\*   docBody  the body version, 1 or N, where the document hash is this value
\*            because the Approval Status value is blanked before hashing
\*            (home/dot_claude/hooks/lib/document-hash.ts:74).
\*            1 = the version the user is approving now
\*            N = a later revision (N = 2 is the smallest model)
\*   docLine  the "- Approval Status:" line, "pending" or "approved"
\*   ledger   the last approvals.log hash for this document, 0 = none
\*            (home/dot_claude/hooks/lib/workflow-approval.ts:236-245)
\*
\* published is a ghost: the highest body version any writer has put on disk.
\* NoLostUpdate says a published version never disappears from the document,
\* i.e. a concurrent write is never silently discarded by the rename.
EXTENDS Naturals

CONSTANT N

VARIABLES docBody, published, docLine, ledger, aHash, aSnap, aTmp, pc

vars == <<docBody, published, docLine, ledger, aHash, aSnap, aTmp, pc>>

Init ==
  /\ docBody = 1
  /\ published = 1
  /\ docLine = "pending"
  /\ ledger = 0
  /\ aHash = 0
  /\ aSnap = 0
  /\ aTmp = 0
  /\ pc = [a |-> "start", b |-> "start"]

\* a: approval-recorder.ts:127-130, the hash read at approval time
\*    -> evaluateApprovalReadiness in workflow-gate.ts: readFileSync + computeDocumentHash.
AReadHash ==
  /\ pc["a"] = "start"
  /\ aHash' = docBody
  /\ pc' = [pc EXCEPT !["a"] = "hashed"]
  /\ UNCHANGED <<docBody, published, docLine, ledger, aSnap, aTmp>>

\* a: workflow-approval-record.ts:124-132 appendApproval
\*    -> workflow-approval.ts:201-213: openSync(O_APPEND), one writeSync, closeSync.
\*    The single write is the state change; open and close change nothing here,
\*    and an O_APPEND write never interleaves mid-line.
AAppendLedger ==
  /\ pc["a"] = "hashed"
  /\ ledger' = aHash
  /\ pc' = [pc EXCEPT !["a"] = "logged"]
  /\ UNCHANGED <<docBody, published, docLine, aHash, aSnap, aTmp>>

\* a: workflow-approval-record.ts:67 lstatSync, :69 readFileSync, :70
\*    setApprovalStatusLine (pure, workflow-marker.ts:122-129): the text the
\*    temp file will be made from.
AReadDoc ==
  /\ pc["a"] = "logged"
  /\ aSnap' = docBody
  /\ pc' = [pc EXCEPT !["a"] = "read"]
  /\ UNCHANGED <<docBody, published, docLine, ledger, aHash, aTmp>>

\* a: workflow-approval-record.ts:72-80, a uniquely named temp file
\*    (pid + randomBytes(4), so no other process reads or writes it),
\*    openSync(temp,"wx"), writeFileSync(fd, updated), fsyncSync, closeSync.
AWriteTmp ==
  /\ pc["a"] = "read"
  /\ aTmp' = aSnap
  /\ pc' = [pc EXCEPT !["a"] = "tmp"]
  /\ UNCHANGED <<docBody, published, docLine, ledger, aHash, aSnap>>

\* a: workflow-approval-record.ts:88-91 readFileSync(path) compared with the
\*    content read at :69. On a mismatch the temp is removed and nothing is
\*    renamed (recordOne then reports loggedOnly / concurrent-edit, :162-169).
ARecheck ==
  /\ pc["a"] = "tmp"
  /\ IF docBody = aSnap
       THEN pc' = [pc EXCEPT !["a"] = "checked"]
       ELSE pc' = [pc EXCEPT !["a"] = "done"]
  /\ UNCHANGED <<docBody, published, docLine, ledger, aHash, aSnap, aTmp>>

\* a: workflow-approval-record.ts:92 renameSync(temp, path). Replaces the whole
\*    document with the snapshot read at :69, whatever was written after the
\*    re-read at :88.
ARename ==
  /\ pc["a"] = "checked"
  /\ docBody' = aTmp
  /\ docLine' = "approved"
  /\ pc' = [pc EXCEPT !["a"] = "done"]
  /\ UNCHANGED <<published, ledger, aHash, aSnap, aTmp>>

\* b: workflow.ts:1335 (stamp), :943 (round), :1817 (triage), or an Edit-tool
\*    write of the document. The CLI reads oldContent and then
\*    writeFileSync(docPath, newContent): a truncate + write, modeled as one
\*    atomic replace. stamp/round/triage refuse to touch the Approval Status
\*    line (workflow.ts:1329, :937, :1811), so the line is kept as it stood.
BWrite ==
  /\ pc["b"] = "start"
  /\ docBody' = N
  /\ published' = N
  /\ pc' = [pc EXCEPT !["b"] = "done"]
  /\ UNCHANGED <<docLine, ledger, aHash, aSnap, aTmp>>

Done ==
  /\ pc = [a |-> "done", b |-> "done"]
  /\ UNCHANGED vars

Next ==
  \/ AReadHash
  \/ AAppendLedger
  \/ AReadDoc
  \/ AWriteTmp
  \/ ARecheck
  \/ ARename
  \/ BWrite
  \/ Done

\* A published body version never disappears from the document again.
NoLostUpdate == docBody >= published

Spec == Init /\ [][Next]_vars

==============================================================================

declare module "claude-code" {
  interface PluginState {
    "delegation-budget": {
      /**
       * Background delegations whose end has not been heard, oldest first,
       * at most 50 (the oldest is dropped past that). A list and not a map
       * so the drop order survives JSON. Gone when the session ends; the
       * ledger lapses the matching pending record after 7 days.
       */
      pending: Array<{
        agentId: string;
        /** The four validated words `delegation open` printed. */
        id: string;
        harness: string;
        model: string;
        effort: string;
        /** `$.clock.now()` at the launch. */
        startedAt: number;
      }>;
      /**
       * Completion and failure lines waiting for delivery, at most 20 (the
       * oldest is dropped past that). They go out with the next Agent or Bash
       * call of the main loop (a call with `agentId`, i.e. a subagent's, does
       * not take them) or with the next task-notification prompt, whichever
       * comes first. A line leaves state when it is taken, so it is delivered
       * at most once; one lost after that stays in `delegation pending`.
       */
      notices: string[];
      bashPending: Array<{
        toolUseId: string;
        rows: Array<{
          id: string;
          harness: string;
          model: string;
          effort: string;
          startedAt: number;
        }>;
      }>;
    };
  }
}

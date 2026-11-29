/**
 * The hard caps the subagent tool enforces, in one place so the tool's advertised limits
 * and the code that refuses are the same numbers.
 *
 * Raised for local use: twelve children run at once, a parallel call may name two dozen
 * tasks (twelve of them live at a time), twelve background runs may be live, and agents
 * may nest five hops below the session. A nested tree multiplies the live process count,
 * so the depth cap is the backstop, not the concurrency cap.
 */

/** How many tasks one parallel call may name. */
export const MAX_PARALLEL_TASKS = 24
/** How many children run at the same time within that call. */
export const MAX_CONCURRENCY = 12
/** How many subagent hops below the root session may spawn; depth 5 may not spawn. */
export const MAX_SUBAGENT_DEPTH = 5
/** Cap on simultaneously running background children. */
export const MAX_BACKGROUND_RUNS = 12
/** Finished background runs kept for status listings and resume. */
export const MAX_FINISHED_RUNS = 20

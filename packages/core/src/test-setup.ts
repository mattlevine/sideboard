/**
 * Tests run from a Sideboard chat inherit that chat's ids. A tool that stamps
 * Needs you or wakes a parent would then write to the person's real store
 * (a test once put a blank "Form" on Needs you). Tests that need an id stub it.
 */
delete process.env.SIDEBOARD_THREAD_ID;
delete process.env.SIDEBOARD_ORCHESTRATOR_THREAD_ID;

/**
 * The "java" half of external-checker-exec.test.ts's fake wrapper -- a
 * process that never exits on its own. Kept alive by a repeating timer
 * (plain idle would let the event loop drain and the process exit, which
 * would defeat the test: it needs this to survive until something kills
 * it, same as a real long-running JVM would).
 */
setInterval(() => {}, 1000);

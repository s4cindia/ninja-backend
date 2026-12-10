/**
 * Reproduces the real shape of veraPDF's install (scripts/install-verapdf.sh):
 * a shell wrapper that launches a long-lived child (java) without `exec`,
 * so the wrapper and its child are two distinct processes in the SAME
 * process group -- exactly the shape external-checker-exec.ts's process-
 * TREE kill (not just a direct kill on the wrapper) exists to handle.
 *
 * Prints "GRANDCHILD_PID:<pid>" so the test can verify the grandchild is
 * also dead after execExternalChecker's timeout fires, then never exits on
 * its own (the spawned grandchild's own live handle keeps this process's
 * event loop alive, same as a real wrapper blocked on java's own exit).
 */
const { spawn } = require('child_process');
const path = require('path');

const grandchild = spawn(process.execPath, [path.join(__dirname, 'fake-grandchild-hang.js')]);
process.stdout.write(`GRANDCHILD_PID:${grandchild.pid}\n`);

'use strict';
// TEMPORARY, test branch only. Reads what the VM reported and says what it shows.
const fs = require('node:fs');
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, ''));
console.log(JSON.stringify(r, null, 2));
if (r.error || !r.done) { console.error('The VM run did not finish:', r.error || 'no "done" mark'); process.exit(1); }

const uacOn = (p) => r[`${p}_enableLUA`] === 1 && r[`${p}_desktopElevated`] === false;
const valid = ['old', 'new', 'off'].every((p) => uacOn(p) && r[`${p}_controlAsInvokerRan`] === true);
const bug = Boolean(r.old_runValue) && r.old_appStarted === false;
const fixed = r.new_appStarted === true && r.new_appStillRunning === true && r.new_appElevated === true &&
  r.new_runValueLeft === '' && r.new_appSurvivesTaskRemoval === true && r.new_taskRestored === true && r.off_taskRemoved === true && r.off_appStarted === false;
console.log(`conditions valid (UAC on, Run entries processed): ${valid}`);
console.log(`bug reproduced in the released version: ${bug}`);
console.log(`new version starts at sign-in and stops doing so when switched off: ${fixed}`);
process.exit(valid && bug && fixed ? 0 : 1);

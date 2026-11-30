import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Contract for every workflow that publishes generated data.
//
// All data writers share the tour-data-writes concurrency group, so a run can
// sit queued for a long time before it starts (2026-11-30: Update Tour Data held
// the lock for 4h, Check JRT365 Source Health waited 22 minutes). The event's
// github.sha is the branch tip at run *creation* time, and actions/checkout
// defaults to it — so when the run finally starts, it builds on a stale main.
// push_generated_commit.sh then rebases the regenerated commit onto the newer
// main and conflicts in ~300 generated tours-page-*.json files, aborting with
// exit 1 (2026-11-30 JRT365 health run 46461726492).
//
// A publishing job must therefore check out the live branch tip
// (`ref: ${{ github.ref_name }}`) instead of the event SHA.

const workflowsDir = path.join(process.cwd(), '.github', 'workflows');
const workflows = fs
  .readdirSync(workflowsDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'));

const LIVE_TIP_CHECKOUT = 'ref: ${{ github.ref_name }}';
const JOB_HEADER = /^ {2}([A-Za-z0-9_-]+):\s*$/;

function jobSlices(text) {
  const lines = text.split('\n');
  const startOfJobs = lines.findIndex((line) => line.trim() === 'jobs:');
  assert.ok(startOfJobs >= 0, 'expected a jobs: block');

  const slices = [];
  let current = null;
  for (let index = startOfJobs + 1; index < lines.length; index += 1) {
    const header = JOB_HEADER.exec(lines[index]);
    if (header) {
      if (current) slices.push(current);
      current = { name: header[1], lines: [] };
      continue;
    }
    if (current) current.lines.push(lines[index]);
  }
  if (current) slices.push(current);
  return slices.map((slice) => ({ name: slice.name, text: slice.lines.join('\n') }));
}

let checkedJobs = 0;

for (const name of workflows) {
  const workflow = fs
    .readFileSync(path.join(workflowsDir, name), 'utf8')
    .replace(/\r\n/g, '\n');

  // Only workflows inside the shared write lock can be queued behind another
  // data writer; a standalone probe (e.g. Check Booking URLs) may safely run
  // from the event SHA.
  if (!workflow.includes('group: tour-data-writes')) continue;

  for (const job of jobSlices(workflow)) {
    if (!job.text.includes('push_generated_commit.sh')) continue;

    const checkout = job.text.indexOf('actions/checkout@');
    assert.ok(
      checkout >= 0,
      `${name}:${job.name} publishes generated data but never checks the repository out`,
    );

    const checkoutStep = job.text.slice(checkout, job.text.indexOf('- name:', checkout + 1) === -1
      ? undefined
      : job.text.indexOf('- name:', checkout + 1));
    assert.ok(
      checkoutStep.includes(LIVE_TIP_CHECKOUT),
      `${name}:${job.name} must check out the live branch tip (with: ${LIVE_TIP_CHECKOUT}) — ` +
        'the event SHA is the tip at run creation, so a run that waited for the lock regenerates ' +
        'from stale data and dies rebasing generated files onto main',
    );
    checkedJobs += 1;
  }
}

assert.ok(checkedJobs >= 4, `expected at least 4 publishing jobs, found ${checkedJobs}`);

console.log(`data writers checkout audit passed (${checkedJobs} publishing jobs)`);

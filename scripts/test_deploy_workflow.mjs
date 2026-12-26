import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const workflowPath = path.join(process.cwd(), '.github', 'workflows', 'deploy.yml');
const workflow = fs.readFileSync(workflowPath, 'utf8');

function mustInclude(snippet, message) {
  assert.ok(workflow.includes(snippet), message);
}

mustInclude('name: Deploy GitHub Pages', 'expected deploy workflow name');
mustInclude('concurrency:', 'expected Pages deploy concurrency control');
mustInclude('group: pages', 'expected a single Pages concurrency group');
mustInclude('cancel-in-progress: true', 'expected newer Pages runs to cancel older queued deployments');
mustInclude('- name: Verify deploy workflow contract', 'expected deploy workflow self-check step');
mustInclude('npm run audit:deploy-workflow', 'expected deploy workflow to run its self-check');
mustInclude('uses: actions/upload-pages-artifact@v5', 'expected Node 24 Pages upload');
mustInclude('uses: actions/deploy-pages@v5', 'expected Node 24 Pages deploy');
assert.doesNotMatch(workflow, /FORCE_JAVASCRIPT_ACTIONS_TO_NODE24|continue-on-error:/);
for (const test of ['map-bus-journey', 'map-bus-heatmap', 'ai-mobile-recovery-e2e', 'ai-mobile-capsule-e2e', 'ai-failure-reason-e2e']) {
  mustInclude(`run: npm run test:${test}`, `expected dedicated blocking step for ${test}`);
}

// Upload, readiness and deploy must target this run attempt, not a prior upload.
const pagesSteps = workflow.match(/      - name: Upload Pages artifact\n([\s\S]*?)      - name: Wait for Pages artifact\n([\s\S]*?)      - name: Deploy to GitHub Pages\n([\s\S]*)$/);
assert.ok(pagesSteps, 'expected a Pages artifact readiness check between upload and deploy');
mustInclude('PAGES_ARTIFACT_NAME: github-pages-${{ github.run_attempt }}', 'expected a separate artifact name for each attempt');
assert.ok(pagesSteps[1].includes('id: pages_upload'));
assert.ok(pagesSteps[1].includes('name: ${{ env.PAGES_ARTIFACT_NAME }}'));
assert.ok(pagesSteps[2].includes('uses: ./.github/actions/wait-for-pages-artifact'));
assert.ok(pagesSteps[2].includes('timeout-minutes: 2'));
assert.ok(pagesSteps[2].includes('artifact-name: ${{ env.PAGES_ARTIFACT_NAME }}'));
assert.ok(pagesSteps[2].includes('artifact-id: ${{ steps.pages_upload.outputs.artifact_id }}'));
assert.ok(!/continue-on-error:|if:/.test(pagesSteps[2] + pagesSteps[3]), 'readiness failure must block Pages deployment');
assert.ok(pagesSteps[3].includes('artifact_name: ${{ env.PAGES_ARTIFACT_NAME }}'));
mustInclude('git worktree add --detach', 'expected CDN artifact publishing to use the checked-out repository credentials');
mustInclude('diff --cached --quiet', 'identical builds must not fail on an empty commit');
mustInclude('git fetch --depth=1 origin refs/heads/cdn-assets', 'fetch only the current CDN snapshot');
mustInclude('git push origin "$(git -C "$artifact_dir" rev-parse HEAD):refs/heads/cdn-assets"', 'expected fast-forward CDN push from authenticated checkout');
assert.doesNotMatch(workflow, /git .*push .*--force/);
mustInclude('cp -a dist/.', 'expected built dist directory to be published to CDN branch');
mustInclude('uses: actions/setup-python@v6', 'expected Python runtime for structured data audits');
mustInclude('python -m pip install requests beautifulsoup4 lxml', 'expected dependencies for structured data audits');

// 数据管线用 GITHUB_TOKEN push，不会触发 push 事件；必须由 workflow_run 把
// 自动落库的数据带到 cdn-assets，否则线上数据只会在人工 push 时前进一格。
mustInclude('workflow_run:', 'expected deploy workflow to react to data pipeline completions');
mustInclude(
  'workflows: ["Update Tour Data", "Refresh Availability Cache"]',
  'expected deploy workflow to watch both data pipelines',
);
mustInclude(
  'github.event.workflow_run.conclusion == \'success\'',
  'expected workflow_run deploys to require a successful data pipeline',
);

assert.ok(
  workflow.indexOf('- name: Verify deploy workflow contract') < workflow.indexOf('- name: Install dependencies'),
  'expected deploy workflow self-check to run before dependency install',
);

console.log('deploy workflow audit passed');

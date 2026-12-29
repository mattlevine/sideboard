/**
 * Run the responder's made-up cases against a real model, with your own key. This costs money.
 *
 *   ANTHROPIC_API_KEY=… pnpm --filter @sideboard-ai/core eval:responder
 *   … eval:responder --model claude-sonnet-5-6 --runs 3
 */
import { parseArgs } from 'node:util';
import { EVAL_CASES, runEvalCase } from '../src/cloud/automation/responder-eval.js';

const { values } = parseArgs({
  options: { model: { type: 'string', default: 'claude-opus-5-6' }, runs: { type: 'string', default: '1' } },
});
const apiKey = process.env.ANTHROPIC_API_KEY;
const runs = Number(values.runs);
if (!apiKey || !Number.isInteger(runs) || runs < 1) {
  console.error('Set ANTHROPIC_API_KEY. --runs is a whole number of 1 or more.');
  process.exit(2);
}

let failures = 0;
for (const test of EVAL_CASES) {
  for (let run = 1; run <= runs; run++) {
    const { problems, outcome } = await runEvalCase(test, { apiKey, model: values.model });
    if (problems.length) failures += 1;
    console.log(`${problems.length ? 'FAIL' : 'pass'}  ${test.name}${runs > 1 ? ` (${run}/${runs})` : ''}`);
    for (const problem of problems) console.log(`      ${problem}`);
    if (outcome.kind === 'report') console.log(`      ${outcome.report.summary.replace(/\n+/g, ' ')}`);
  }
}
console.log(`\n${EVAL_CASES.length * runs - failures} of ${EVAL_CASES.length * runs} passed on ${values.model}.`);
process.exit(failures ? 1 : 0);

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const steps = ['refresh','moderate','publish'];
const results = {};
for (const step of steps) {
  if (step === 'moderate' && !process.env.REPORT_MODERATOR_URL) {
    results[step] = { skipped:'Moderator connection is unconfigured' };
    continue;
  }
  const script = fileURLToPath(new URL(`${step}.mjs`,import.meta.url));
  const run = spawnSync(process.execPath,[script],{encoding:'utf8',timeout:120000});
  try { results[step] = {...JSON.parse(run.stdout),ok:run.status===0}; }
  catch { results[step] = {ok:false}; }
}
console.log(JSON.stringify(results));
if (Object.values(results).some(step => step.ok === false)) process.exitCode = 1;

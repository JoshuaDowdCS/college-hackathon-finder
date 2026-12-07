import { readFile, writeFile } from 'node:fs/promises';

const environments = ['staging','production'];
const environment = process.argv[2];
if (!environments.includes(environment)) throw new Error('Pass staging or production');
const config = JSON.parse(await readFile('wrangler.jsonc','utf8'));
const target = config.env[environment];
const ids = [process.env.CATALOG_HYPERDRIVE_ID,process.env.INTAKE_HYPERDRIVE_ID];
if (!ids.every(id => /^[a-f0-9]{32}$/i.test(id ?? '') && !/^0{30,}/.test(id)) || ids[0]===ids[1]) {
  throw new Error('Set distinct catalog and intake Hyperdrive configuration IDs');
}
const site = new URL(process.env.SITE_ORIGIN ?? '');
if (site.protocol !== 'https:' || site.href !== site.origin + '/') throw new Error('Use the Worker HTTPS origin');
target.vars = {...target.vars,SITE_ORIGIN:site.origin};
target.hyperdrive.forEach((binding,index) => { binding.id = ids[index]; });
await writeFile('.wrangler/release.json',JSON.stringify({
  ...config, main:'../src/app.mjs', env:{[environment]:target},
}),{mode:0o600});

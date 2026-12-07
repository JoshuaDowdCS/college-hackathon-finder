import { serve } from '@hono/node-server';
import { randomBytes } from 'node:crypto';
import app from './app.mjs';

const port = Number(process.env.PORT ?? 8787);
const env = {...process.env, FORM_SECRET:process.env.FORM_SECRET ?? randomBytes(32).toString('hex')};
serve({fetch:request => app.fetch(request,env),hostname:'127.0.0.1',port},() => {
  console.log(`Hackathon Finder: http://127.0.0.1:${port}`);
});

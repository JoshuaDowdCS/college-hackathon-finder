import { fixtureEdition } from '../fixtures/edition.mjs';
import { database } from './db.mjs';
import { publishCatalog } from './catalog-write.mjs';

const url = process.env.CATALOG_PUBLISH_URL;
const destination = new URL(url);
if (destination.hostname !== '127.0.0.1') throw new Error('Seed fixtures into loopback-only local databases');
console.log(JSON.stringify(await database(url, db => publishCatalog(db,[fixtureEdition()],[]))));

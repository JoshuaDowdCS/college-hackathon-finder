import { z } from 'zod';

export const states = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');
const id = z.string().max(100).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });

export const publicUrl = z.string().max(2048).url().refine(value => {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) &&
    !/\.(local|internal|localhost|test|invalid|example)$/i.test(url.hostname);
}, 'Enter a public HTTPS URL');

const timeZone = z.string().max(60).refine(value => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; }
  catch { return false; }
});
const source = z.strictObject({
  url: publicUrl,
  label: z.string().min(1).max(160),
  kind: z.enum(['organizer','university','directory']),
  claims: z.array(z.enum(['dates','affiliation','application','deadline','eligibility','status','format'])).min(1),
});

export const editionModel = z.strictObject({
  id, event_key: id, edition_key: id,
  name: z.string().trim().min(1).max(160),
  campus: z.string().trim().min(1).max(160),
  state: z.enum(states),
  city: z.string().max(100).nullable(),
  format: z.enum(['in-person','online','hybrid','unknown']),
  starts_on: date.nullable(),
  ends_on: date.nullable(),
  event_status: z.enum(['scheduled','cancelled','postponed','lead']),
  registration: z.enum(['open','closed','upcoming','unknown']),
  deadline_on: date.nullable(),
  deadline_at: timestamp.nullable(),
  time_zone: timeZone.nullable(),
  verification: z.enum(['verified','lead','disputed']),
  verified_at: timestamp,
  registration_checked_at: timestamp.nullable(),
  eligibility: z.string().max(1200).nullable(),
  organizer_url: publicUrl,
  application_url: publicUrl.nullable(),
  sources: z.array(source).min(1).max(12),
  aliases: z.array(z.string().min(1).max(80)).max(25),
}).superRefine((record, ctx) => {
  const evidence = new Set(record.sources.filter(source => source.kind !== 'directory').flatMap(source => source.claims));
  const invalid = message => ctx.addIssue({ code: 'custom', message });
  if (record.ends_on && (!record.starts_on || record.ends_on < record.starts_on)) invalid('Invalid event dates');
  if (record.deadline_at && (!record.deadline_on || !record.time_zone)) invalid('Timed deadlines need a local date and time zone');
  if (record.deadline_at && record.deadline_on && record.time_zone && timeZone.safeParse(record.time_zone).success) {
    const localized = new Intl.DateTimeFormat('en-CA',{
      timeZone:record.time_zone,year:'numeric',month:'2-digit',day:'2-digit',
    }).format(new Date(record.deadline_at));
    if (localized !== record.deadline_on) invalid('Timed deadline must agree with its local date');
  }
  if (record.verification === 'verified' && (!record.starts_on || !evidence.has('dates') || !evidence.has('affiliation'))) {
    invalid('Verification requires a published date and official affiliation evidence');
  }
  if (record.registration === 'open' && (!evidence.has('application') || !record.registration_checked_at || !record.application_url)) {
    invalid('Open registration requires checked official application evidence');
  }
  if ((record.deadline_at || record.deadline_on) && !evidence.has('deadline')) invalid('Deadline requires official evidence');
  if (['cancelled','postponed'].includes(record.event_status) && !evidence.has('status')) invalid('Event status requires official evidence');
  if ([record.verified_at, record.registration_checked_at].some(value => value && Date.parse(value) > Date.now() + 300000)) {
    invalid('Evidence timestamp is in the future');
  }
});

export const reportModel = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event'), name: z.string().trim().min(2).max(160), campus: z.string().trim().min(2).max(160), source_url: publicUrl }),
  z.strictObject({ kind: z.literal('correction'), edition: id, field: z.enum(['deadline','event_status','dates','application','eligibility','other']), proposed: z.string().trim().min(2).max(1000), source_url: publicUrl }),
]);

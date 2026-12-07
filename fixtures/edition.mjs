export function fixtureEdition(overrides = {}) {
  const now = new Date();
  const day = offset => new Date(Number(now)+offset*86400000).toISOString().slice(0,10);
  return {
    id:'fixture-hacks-edition-1',event_key:'fixture-hacks',edition_key:'edition-1',
    name:'Fixture Hacks',campus:'Fixture College',state:'CA',city:'Fixture City',format:'in-person',
    starts_on:day(12),ends_on:day(13),event_status:'scheduled',registration:'open',
    deadline_on:day(8),deadline_at:null,time_zone:null,verification:'verified',
    verified_at:now.toISOString(), registration_checked_at:now.toISOString(),
    eligibility:'Enrolled college students',organizer_url:'https://fixturehacks.org/',
    application_url:'https://fixturehacks.org/apply',
    sources:[{url:'https://fixturehacks.org/',label:'Example organizer',kind:'organizer',claims:['dates','affiliation','application','deadline','status']}],
    aliases:['Fixturethon'], ...overrides,
  };
}

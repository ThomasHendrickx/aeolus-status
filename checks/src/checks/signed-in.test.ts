import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import type { Context } from '../context.ts';
import { evaluate } from '../engine.ts';
import type { Memory } from '../memory.ts';
import { inOrder } from '../order.ts';
import { acceptsProbeTerms, closeSession, signInFresh } from '../session.ts';
import { NotChecked } from '../types.ts';
import { accountSignIn, aeolusApp, bridge, consoleOverview } from './signed-in.ts';

const timing = { timeoutMs: 60_000, retryDelayMs: 0, sleep: () => Promise.resolve() };
const PROBE = 'probe@mail.test';

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}
const html = (response: ServerResponse, body: string, status = 200): void => {
  response.writeHead(status, { 'content-type': 'text/html' });
  response.end(body);
};

const tile = '<div data-testid="harbour-tile">a ship</div>';
const probeTile = '<div data-testid="harbour-tile">probe-ship</div>';
const shipPage = '<main>This conversation is not available.</main>';
const worldAtStart = () => ({ mail: true, acceptEmail: true, autoAppSignIn: false, appNoFleet: false, appEndsSession: false, accountFleet: false, accountEmptyState: false, consoleAllowed: true, consoleHandoffBroken: false, chooseOrganisation: false, redeemLink: true, needsTerms: false, accountHome: '<main><h1>Home</h1><h2>Your account</h2></main>', consolePage: `<main>${tile}</main>`, bridgePage: '<main><h1>Bridge</h1></main>', homePage: '<main><h1>Home</h1></main>', fleetPage: `<main data-testid="fleet">${probeTile}</main>`, shipPage });const world = worldAtStart();
let servers: Server[] = [];
let env: Record<string, string> = {};
const inbox: { id: string; text: string }[] = [];
let mailThrottled = 0;

before(async () => {
  const mail = await listen((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method !== 'POST' && mailThrottled > 0) {
      mailThrottled -= 1;
      response.writeHead(429).end();
    } else if (request.method === 'POST') {
      response.end('{"token":"t"}');
    } else if (request.method === 'DELETE') {
      inbox.splice(0, inbox.length);
      response.writeHead(204).end();
    } else if (request.url === '/messages') {
      response.end(JSON.stringify({ 'hydra:member': inbox.map(({ id }) => ({ id })) }));
    } else {
      response.end(JSON.stringify({ text: inbox[0]?.text }));
    }
  });
  const gateway = await listen((_, response) => html(response, world.bridgePage));
  const consoleApp = await listen((request, response) => {
    if (request.url === '/background') { setTimeout(() => response.end('done'), 5_200); return; }
    if (!world.consoleAllowed) response.writeHead(302, { location: `${account.origin}/account` }).end();
    else if (world.consoleHandoffBroken) response.writeHead(302, { location: `${account.origin}/sign-in` }).end();
    else html(response, world.consolePage);
  });
  const fleet = await listen((_, response) => {
    response.setHeader('content-type', 'application/json');
    response.end('{"shipId":"shp_probe","fleetId":"flt_probe","name":"probe-ship"}');
  });
  const app = await listen((request, response) => {
    const path = request.url?.split('?')[0];
    if (path === '/sign-in/start') {
      if (world.appNoFleet) {
        response.writeHead(302, { location: `${account.origin}/account`, ...(world.appEndsSession ? { 'set-cookie': 'signed-in=; Path=/; Max-Age=0' } : {}) }).end();
        return;
      }
      if (world.autoAppSignIn) { response.writeHead(302, { location: '/' }).end(); return; }
      html(response, '<button data-testid="sign-in-continue" onclick="location=\'/\'">Sign in</button>');
    } else if (path === '/fleet') {
      html(response, world.fleetPage);
    } else if (path === '/conversations/shp_probe') {
      html(response, world.shipPage);
    } else {
      html(response, world.homePage);
    }
  });
  const account = await listen((request, response) => {
    if (request.url === '/sign-in') {
      html(response, `<h1>Sign in</h1><form action="/ask"><label for="e">Email</label><input id="e" name="email" type="email" required><button>Continue</button></form>`);
    } else if (request.url?.startsWith('/ask?')) {
      const email = new URL(request.url, account.origin).searchParams.get('email');
      if (world.acceptEmail && email === PROBE && world.mail) {
        inbox.push({ id: '1', text: `Your link: ${account.origin}/link?token=a&amp;b=1 thanks` });
      }
      html(response, world.acceptEmail && email === PROBE ? '<h1>Check your mail</h1>' : '<h1>Could not send mail</h1>');
    } else if (request.url?.startsWith('/link')) {
      if (!world.redeemLink) {
        response.writeHead(302, { location: '/sign-in' }).end();
      } else if (world.chooseOrganisation) {
        html(response, `<main><h1>Choose your organisation</h1><ul><li><button onclick="location='/choose-other'">Other organisation</button></li><li><button onclick="location='/choose-probe'">Status probe</button></li></ul></main>`);
      } else {
        response.writeHead(302, { location: '/account', 'set-cookie': 'signed-in=yes; Path=/' }).end();
      }
    } else if (request.url === '/choose-probe') {
      response.writeHead(302, { location: '/account', 'set-cookie': 'signed-in=yes; Path=/' }).end();
    } else if (request.url === '/choose-other') {
      html(response, '<main><h1>Wrong organisation</h1></main>');
    } else if (request.url === '/welcome') {
      if (request.headers.cookie?.includes('signed-in=yes')) {
        html(response, '<main><h1>Welcome to Aeolus</h1><p>Signed in as probe@mail.test.</p><form action="/accept" method="post"><label><input type="checkbox" required> I accept the terms and privacy notice</label><button>Continue</button></form></main>');
      } else {
        response.writeHead(302, { location: '/sign-in' }).end();
      }
    } else if (request.url === '/accept' && request.method === 'POST') {
      world.needsTerms = false;
      response.writeHead(302, { location: '/account' }).end();
    } else if (request.url === '/account') {
      if (request.headers.cookie?.includes('signed-in=yes') && world.needsTerms) {
        response.writeHead(302, { location: '/welcome' }).end();
      } else if (request.headers.cookie?.includes('signed-in=yes')) {
        html(response, world.accountHome + (world.accountEmptyState ? '<div data-testid="account-no-fleet">Your organisation has no fleet now.</div>' : `<section aria-labelledby="home-fleets"><h2 id="home-fleets">Your fleets</h2><ul>${world.accountFleet ? '<li>Example fleet</li>' : ''}</ul>${world.consoleAllowed ? '<a href="/fleet">Open fleet</a>' : ''}</section>`));
      } else {
        response.writeHead(302, { location: '/sign-in' }).end();
      }
    } else if (request.url === '/organisation/fleets') {
      html(response, `<button onclick="location='${consoleApp.origin}/'">Open in console</button>`);
    } else {
      html(response, 'no', 404);
    }
  });
  servers = [mail.server, gateway.server, consoleApp.server, app.server, account.server, fleet.server];
  env = { GITHUB_REF: 'refs/heads/main', PROBE_MAIL_ADDRESS: PROBE, PROBE_MAIL_PASSWORD: 'p', MAIL_API: mail.origin, ACCOUNT_URL: account.origin, GATEWAY_URL: gateway.origin, CONSOLE_URL: consoleApp.origin, APP_URL: app.origin, MAIL_WAIT_MS: '1500', FLEET_URL: fleet.origin, FLEET_PROBE_TOKEN: 'x' };
});
after(() => {
  for (const server of servers) {
    server.close();
  }
});

function fresh(over: Record<string, string> = {}, memory?: Memory): Context {
  return { env: { ...env, ...over }, fetch, now: () => Date.now(), memory };
}
/** What one run leaves for the next, held in a map for the test. */
function memoryOf(): Memory {
  const held = new Map<string, string>();
  return { read: (key) => held.get(key), write: (key, value) => { if (value === undefined) held.delete(key); else held.set(key, value); } };
}
async function run(check: Parameters<typeof evaluate>[0], context = fresh()): Promise<unknown> {
  try {
    if ((check as { session?: string }).session === 'uses') {
      await evaluate(accountSignIn, context, timing);
    }
    return await evaluate(check as never, context, timing);
  } finally {
    await closeSession(context);
  }
}
function reset(): void {
  Object.assign(world, worldAtStart());
  inbox.splice(0, inbox.length);
}

test('branch runs skip signed-in checks without touching the account or mailbox', async () => {
  reset();
  inbox.push({ id: 'scheduled', text: 'scheduled sign-in mail' });
  for (const ref of ['refs/heads/feature', 'refs/pull/30/merge', 'refs/tags/main', '']) {
    let requests = 0;
    const context = fresh({ GITHUB_REF: ref, ACCEPT_PROBE_TERMS: 'true' });
    context.fetch = (() => { requests += 1; throw new Error('unexpected request'); }) as typeof fetch;
    for (const check of [accountSignIn, consoleOverview, bridge, aeolusApp]) {
      const outcome = await evaluate(check, context, timing);
      assert.ok(outcome instanceof NotChecked);
      assert.equal(outcome.message, 'branch run');
    }
    assert.equal(requests, 0);
    assert.deepEqual(inbox, [{ id: 'scheduled', text: 'scheduled sign-in mail' }]);
  }
});

test('terms input is honoured only on main', () => {
  assert.equal(acceptsProbeTerms(fresh({ GITHUB_REF: 'refs/heads/main', ACCEPT_PROBE_TERMS: 'true' })), true);
  assert.equal(acceptsProbeTerms(fresh({ GITHUB_REF: 'refs/heads/main', ACCEPT_PROBE_TERMS: 'false' })), false);
  for (const ref of ['refs/heads/feature', 'refs/pull/30/merge', 'refs/tags/main', '']) {
    assert.equal(acceptsProbeTerms(fresh({ GITHUB_REF: ref, ACCEPT_PROBE_TERMS: 'true' })), false);
  }
});

test('mail sign-in ends on the protected account home, not Bridge', { timeout: 30_000 }, async () => {
  reset();
  const context = fresh();
  try {
    assert.deepEqual(await evaluate({ ...accountSignIn, timeoutMs: 6_000 }, context, timing), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
  } finally {
    await closeSession(context);
  }
});

test('a sign-in page that does not accept the email reports down', { timeout: 30_000 }, async () => {
  reset();
  world.acceptEmail = false;
  const context = fresh();
  try {
    const { tryOnce } = await import('../engine.ts');
    assert.deepEqual(await tryOnce(accountSignIn, context, 25_000), { state: 'down', detail: 'the sign-in page did not take an email' });
  } finally {
    await closeSession(context);
  }
});

test('mail sign-in chooses the configured probe organisation before checking its home', { timeout: 30_000 }, async () => {
  reset();
  world.chooseOrganisation = true;
  const context = fresh({ PROBE_ORGANISATION: 'Status probe' });
  try {
    assert.deepEqual(await evaluate({ ...accountSignIn, timeoutMs: 6_000 }, context, timing), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
  } finally {
    await closeSession(context);
  }
});

test('mail sign-in succeeds at authenticated terms, with dependent pages not checked', { timeout: 30_000 }, async () => {
  reset();
  world.chooseOrganisation = true;
  world.needsTerms = true;
  const context = fresh({ PROBE_ORGANISATION: 'Status probe' });
  try {
    assert.deepEqual(await evaluate({ ...accountSignIn, timeoutMs: 2_000 }, context, timing), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
    assert.equal(world.needsTerms, true);
    for (const check of [consoleOverview, bridge, aeolusApp]) {
      const outcome = await evaluate(check, context, timing);
      assert.ok(outcome instanceof NotChecked);
      assert.equal(outcome.message, 'the probe must accept the account terms before these pages can be checked');
    }
  } finally {
    await closeSession(context);
  }
});

test('terms are accepted only when explicitly enabled', { timeout: 30_000 }, async () => {
  reset();
  world.chooseOrganisation = true;
  world.needsTerms = true;
  const context = fresh({ PROBE_ORGANISATION: 'Status probe', ACCEPT_PROBE_TERMS: 'true' });
  try {
    assert.deepEqual(await evaluate(accountSignIn, context, timing), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
    assert.equal(world.needsTerms, false);
    assert.deepEqual(await evaluate(bridge, context, timing), { state: 'up', detail: 'Bridge loads' });
  } finally {
    await closeSession(context);
  }
});

test('a configured organisation absent from the chooser fails explicitly', { timeout: 30_000 }, async () => {
  reset();
  world.chooseOrganisation = true;
  const context = fresh({ PROBE_ORGANISATION: 'Missing organisation' });
  try {
    assert.deepEqual(await evaluate({ ...accountSignIn, timeoutMs: 2_000 }, context, timing), { state: 'down', detail: 'the configured probe organisation was not offered' });
  } finally {
    await closeSession(context);
  }
});

test('an organisation chooser without probe configuration is not a product outage', { timeout: 30_000 }, async () => {
  reset();
  world.chooseOrganisation = true;
  const context = fresh();
  try {
    const outcome = await evaluate({ ...accountSignIn, timeoutMs: 2_000 }, context, timing);
    assert.ok(outcome instanceof NotChecked);
  } finally {
    await closeSession(context);
  }
});

test('a mailed link that leaves the probe signed out is still down', { timeout: 30_000 }, async () => {
  reset();
  world.redeemLink = false;
  const context = fresh();
  try {
    const outcome = await evaluate({ ...accountSignIn, timeoutMs: 2_000 }, context, timing);
    assert.ok('state' in outcome);
    assert.equal(outcome.state, 'down');
  } finally {
    await closeSession(context);
  }
});

test('with everything healthy the sign-in, console, Bridge and app are up', { timeout: 120_000 }, async () => {
  reset();
  const context = fresh();
  try {
    assert.deepEqual(await evaluate(accountSignIn, context, timing), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
    assert.deepEqual(await evaluate(consoleOverview, context, timing), { state: 'up', detail: 'the console loads' });
    assert.deepEqual(await evaluate(bridge, context, timing), { state: 'up', detail: 'Bridge loads' });
    assert.deepEqual(await evaluate(aeolusApp, context, timing), { state: 'up', detail: 'the app loads' });
  } finally {
    await closeSession(context);
  }
});

test('console budget measures the first visible ship even when background work continues', { timeout: 30_000 }, async () => {
  reset();
  world.consolePage = `<main>${tile}<script>fetch('/background')</script></main>`;
  assert.deepEqual(await run(consoleOverview), { state: 'up', detail: 'the console loads' });
});

const slowConsole = `<main><script>setTimeout(() => { document.querySelector('main').innerHTML = '${tile}'; }, 5200)</script></main>`;
const SLOW_ONCE = /^the console took [0-9]+(?:\.[0-9]+)? s to load, one slow run$/;

test('console with the first ship after five seconds on one run only is still up', { timeout: 30_000 }, async () => {
  reset();
  world.consolePage = slowConsole;
  const result = await run(consoleOverview, fresh({}, memoryOf())) as { state: string; detail: string };
  assert.equal(result.state, 'up');
  assert.match(result.detail, SLOW_ONCE);
});

test('console is degraded when the first ship appears after five seconds on two runs in a row', { timeout: 60_000 }, async () => {
  reset();
  world.consolePage = slowConsole;
  const memory = memoryOf();
  assert.equal((await run(consoleOverview, fresh({}, memory)) as { state: string }).state, 'up');
  const result = await run(consoleOverview, fresh({}, memory)) as { state: string; detail: string };
  assert.equal(result.state, 'degraded');
  assert.match(result.detail, /^the console took [0-9]+(?:\.[0-9]+)? s to load, two slow runs in a row$/);
});

test('a quick or failed console run between two slow ones breaks the row', { timeout: 120_000 }, async () => {
  reset();
  const memory = memoryOf();
  world.consolePage = slowConsole;
  await run(consoleOverview, fresh({}, memory));
  world.consolePage = `<main>${tile}</main>`;
  assert.deepEqual(await run(consoleOverview, fresh({}, memory)), { state: 'up', detail: 'the console loads' });
  world.consolePage = slowConsole;
  assert.match((await run(consoleOverview, fresh({}, memory)) as { detail: string }).detail, SLOW_ONCE);
  world.consolePage = '<main>no ship</main>';
  assert.equal((await run(consoleOverview, fresh({}, memory)) as { state: string }).state, 'down');
  world.consolePage = slowConsole;
  assert.equal((await run(consoleOverview, fresh({}, memory)) as { state: string }).state, 'up');
});

test('a probe mailbox that answers 429 a few times is waited for, and the sign-in is up', { timeout: 120_000 }, async () => {
  reset();
  mailThrottled = 3;
  try {
    assert.deepEqual(await run(accountSignIn, fresh({ MAIL_BACKOFF_MS: '20' })), { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' });
  } finally {
    mailThrottled = 0;
  }
});

test('a sign-in mail that never arrives is down for the sign-in, and the others are not checked', { timeout: 120_000 }, async () => {
  reset();
  world.mail = false;
  const context = fresh();
  try {
    assert.deepEqual(await evaluate(accountSignIn, context, timing), { state: 'down', detail: 'no sign-in mail arrived in time' });
    assert.ok((await evaluate(consoleOverview, context, timing)) instanceof NotChecked);
  } finally {
    await closeSession(context);
  }
});

test('the app crashing into its error boundary is down', { timeout: 120_000 }, async () => {
  reset();
  world.homePage = '<main><h1>This page did not open</h1><button data-testid="page-did-not-open-try-again">Try again</button></main>';
  assert.deepEqual(await run(aeolusApp), { state: 'down', detail: 'the page shows an error' });
});

test('a script error on a page is down, with a count', { timeout: 120_000 }, async () => {
  reset();
  world.bridgePage = '<main><h1>Bridge</h1><script>throw new Error("boom")</script></main>';
  assert.deepEqual(await run(bridge), { state: 'down', detail: 'the page raised 1 script error' });
});

test('a console that shows no ship is down; so is a fleet page with none', { timeout: 120_000 }, async () => {
  reset();
  world.consolePage = '<main><h1>Your fleet</h1></main>';
  assert.deepEqual(await run(consoleOverview), { state: 'down', detail: 'the page shows no ship' });
  reset();
  world.fleetPage = '<main data-testid="fleet"></main>';
  assert.deepEqual(await run(aeolusApp), { state: 'down', detail: 'the page shows no ship' });
});

test('an app whose fleet page shows other ships but not the probe own is down', { timeout: 120_000 }, async () => {
  reset();
  world.fleetPage = `<main data-testid="fleet">${tile}</main>`;
  assert.deepEqual(await run(aeolusApp), { state: 'down', detail: 'the page does not show the probe\'s own ship' });
});

test('a fleet-only member can pass the app check without opening a conversation', { timeout: 120_000 }, async () => {
  reset();
  assert.deepEqual(await run(aeolusApp), { state: 'up', detail: 'the app loads' });
});

test('the signed-in page checks keep the 30 second default and use the session the sign-in opened', () => {
  for (const check of [consoleOverview, bridge, aeolusApp]) {
    assert.equal(check.timeoutMs, undefined);
    assert.equal(check.session, 'uses');
  }
  assert.equal(accountSignIn.session, 'opens');
  assert.ok((accountSignIn.timeoutMs ?? Infinity) <= 200_000);
});

test('a page check without a sign-in before it is not checked, and does not sign in itself', async () => {
  reset();
  const context = fresh();
  try {
    assert.ok((await evaluate(bridge, context, timing)) instanceof NotChecked);
    assert.deepEqual(inbox, []);
  } finally {
    await closeSession(context);
  }
});

test('a sign-in whose mail never comes stops when its time is up, not when the mail wait ends', { timeout: 30_000 }, async () => {
  reset();
  world.mail = false;
  const context = fresh({ MAIL_WAIT_MS: '600000' });
  const controller = new AbortController();
  setTimeout(() => { controller.abort(); }, 1_500);
  const started = Date.now();
  try {
    await assert.rejects(signInFresh(context, controller.signal));
    assert.ok(Date.now() - started < 15_000);
  } finally {
    await closeSession(context);
  }
});

test('checks that use the session start after the ones that open it, the rest at once', async () => {
  const log: string[] = [];
  const check = (slug: string, session?: 'opens' | 'uses') => ({ slug, session }) as never;
  await inOrder([check('page-a', 'uses'), check('sign-in', 'opens'), check('plain')], async (item: { slug: string }) => {
    log.push(`start ${item.slug}`);
    await new Promise((done) => setTimeout(done, item.slug === 'sign-in' ? 50 : 1));
    log.push(`end ${item.slug}`);
  });
  assert.ok(log.indexOf('end sign-in') < log.indexOf('start page-a'));
  assert.ok(log.indexOf('start plain') < log.indexOf('end sign-in'));
});

test('without the probe mailbox nothing is checked', async () => {
  const outcome = await run(accountSignIn, fresh({ PROBE_MAIL_ADDRESS: '' }));
  assert.ok(outcome instanceof NotChecked);
});


test('a probe without an openable fleet is not checked, never down', { timeout: 15000 }, async () => {
  reset();
  world.consoleAllowed = false;
  world.accountFleet = true;
  const result = await run({ ...consoleOverview, timeoutMs: 6000 });
  assert.ok(result instanceof NotChecked);
  assert.equal(result.message, 'the probe account has no openable fleet');
});

test('a member redirected to sign-in from the direct console address is down', { timeout: 15000 }, async () => {
  reset();
  world.consoleHandoffBroken = true;
  const result = await run({ ...consoleOverview, timeoutMs: 6000 });
  assert.ok(!(result instanceof NotChecked));
  assert.ok(typeof result === 'object' && result !== null && 'state' in result);
  assert.equal(result.state, 'down');
});

test('browser app sign-in can advance automatically without a continue button', { timeout: 15000 }, async () => {
  reset();
  world.autoAppSignIn = true;
  assert.deepEqual(await run({ ...aeolusApp, timeoutMs: 6000 }), { state: 'up', detail: 'the app loads' });
});


test('app returning to authenticated Account without an openable fleet is not checked', { timeout: 15000 }, async () => {
  reset();
  world.appNoFleet = true;
  world.consoleAllowed = false;
  const result = await run({ ...aeolusApp, timeoutMs: 6000 });
  assert.ok(result instanceof NotChecked);
  assert.equal(result.message, 'the probe account has no openable fleet');
});

test('app returning to Account with a fleet listed is still down', { timeout: 15000 }, async () => {
  reset();
  world.appNoFleet = true;
  world.accountFleet = true;
  const result = await run({ ...aeolusApp, timeoutMs: 6000 });
  assert.ok(!(result instanceof NotChecked));
  assert.ok(typeof result === 'object' && result !== null && 'state' in result);
  assert.equal(result.state, 'down');
});

test('app returning to Account with the no-fleet empty state is not checked', { timeout: 15000 }, async () => {
  reset();
  world.appNoFleet = true;
  world.accountEmptyState = true;
  const result = await run({ ...aeolusApp, timeoutMs: 6000 });
  assert.ok(result instanceof NotChecked);
  assert.equal(result.message, 'the probe account has no openable fleet');
});

test('app returning to Account after losing sign-in is still down', { timeout: 20000 }, async () => {
  reset();
  world.appNoFleet = true;
  world.appEndsSession = true;
  const result = await run({ ...aeolusApp, timeoutMs: 6000 });
  assert.ok(!(result instanceof NotChecked));
  assert.ok(typeof result === 'object' && result !== null && 'state' in result);
  assert.equal(result.state, 'down');
});

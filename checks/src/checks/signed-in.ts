import type { Page } from 'playwright';

import { loadWithAssets, PAGE_BUDGET_MS } from '../browser.ts';
import type { Context } from '../context.ts';
import { probe } from '../fleet.ts';
import { sessionOrNotChecked, signInFresh, urlOf } from '../session.ts';
import { type Check, Failure, type Outcome, NotChecked } from '../types.ts';

/** The sign-in check's try: its mail may take up to 2.5 minutes (over 2 is degraded), and the page steps on each side of it 20 seconds. The checks that use the session keep the 30 seconds. */
const SIGN_IN_TIMEOUT_MS = 200_000;

const SIGN_IN_MAIL_SLOW_MS = 120_000;

/** What a page of the apps shows when it crashed or could not read the fleet: the error boundary, the fleet-not-answering notice, an alert. */
const ERROR_SHOWN_CSS = '[data-testid="page-did-not-open-try-again"], [data-testid="fleet-not-answering-status"], [data-testid="harbour-error"]';
const ERROR_SHOWN_TEXT = /This page did not open|Application error|Something went wrong/;

/** Opens a page as the probe account does and fails on a script error, an error page, or an assertion; returns how long the load took. */
async function openSigned(page: Page, url: string, onShipTiming?: (timing: Promise<number | undefined>) => void): Promise<number> {
  let scriptErrors = 0;
  page.on('pageerror', () => {
    scriptErrors += 1;
  });
  const took = await loadWithAssets(page, url, { consoleTiming: !!onShipTiming, onShipTiming });
  if (new URL(page.url()).pathname.startsWith('/sign-in')) {
    throw new Failure('the page asked the signed-in probe to sign in again');
  }
  if (await page.locator(ERROR_SHOWN_CSS).or(page.getByText(ERROR_SHOWN_TEXT)).first().isVisible()) {
    throw new Failure('the page shows an error');
  }
  if (scriptErrors > 0) {
    throw new Failure(`the page raised ${String(scriptErrors)} script error${scriptErrors === 1 ? '' : 's'}`);
  }
  return took;
}

async function shipsShown(page: Page): Promise<void> {
  try {
    await page.locator('[data-testid="harbour-tile"], a[href^="/ships/"]').first().waitFor({ timeout: 10_000 });
  } catch {
    throw new Failure('the page shows no ship');
  }
}

/** A fresh page in the run's signed-in session, closed when the check ends or its time is up. */
async function inSession<T>(context: Context, signal: AbortSignal, run: (page: Page) => Promise<T>): Promise<T> {
  const page = await sessionOrNotChecked(context).context.newPage();
  const close = (): void => void page.close().catch(() => undefined);
  signal.addEventListener('abort', close);
  try {
    page.setDefaultTimeout(20_000);
    return await run(page);
  } finally {
    signal.removeEventListener('abort', close);
    await page.close().catch(() => undefined);
  }
}

async function noOpenableFleet(page: Page): Promise<boolean> {
  const sections = page.getByRole('region').filter({ has: page.getByRole('heading', { name: /^Your (?:fleets|organisation’s fleets)$/ }) });
  const emptyState = page.getByTestId('account-no-fleet');
  return await emptyState.isVisible() || (await sections.count() === 1 && await sections.locator('ul').count() === 1 && await sections.locator('li').count() === 0 && await sections.getByRole('link', { name: /^Open / }).count() === 0 && await sections.getByRole('button', { name: /^Open / }).count() === 0);
}

function verdict(took: number, what: string): Outcome {
  return took > PAGE_BUDGET_MS ? { state: 'degraded', detail: `${what} took ${String(Math.round(took / 100) / 10)} s to load` } : { state: 'up', detail: `${what} loads` };
}

/** Account app and sign-in, 2: the probe account asks for a link, the check reads the mail and follows it to a signed-in page. A mail over 2 minutes is degraded. */
export const accountSignIn: Check<Context> = {
  name: 'Account: sign-in by mail',
  slug: 'check-account-sign-in',
  cadence: 'fifteen',
  timeoutMs: SIGN_IN_TIMEOUT_MS,
  session: 'opens',
  async run(context, signal) {
    const { mailMs } = await signInFresh(context, signal);
    return mailMs > SIGN_IN_MAIL_SLOW_MS
      ? { state: 'degraded', detail: `the sign-in mail took ${String(Math.round(mailMs / 6_000) / 10)} minutes` }
      : { state: 'up', detail: 'a sign-in link mailed and followed to a signed-in page' };
  },
};

const CONSOLE = 'check-console';
const SLOW = 'slow';
const NOT_SLOW = 'not slow';

/** Whether the run before was slow, read on a run's first try: a retry within the same run must not read what its own first try wrote. */
const slowBefore = new WeakMap<Context, boolean>();

/**
 * Console: the signed-in member opens the fleet overview directly. Over the 5 second budget is degraded only on two runs in a row:
 * a slow run is remembered for the next, and any other outcome (quick, or failed) breaks the row. A run not checked leaves the memory as it was.
 */
export const consoleOverview: Check<Context> = {
  name: 'Console: signed-in overview',
  slug: CONSOLE,
  cadence: 'fifteen',
  session: 'uses',
  async run(context, signal) {
    if (!slowBefore.has(context)) slowBefore.set(context, context.memory?.read(CONSOLE) === SLOW);
    const wasSlow = slowBefore.get(context) === true;
    let took: number;
    try {
      took = await overviewTook(context, signal);
    } catch (error) {
      if (!(error instanceof NotChecked)) context.memory?.write(CONSOLE, NOT_SLOW);
      throw error;
    }
    if (took <= PAGE_BUDGET_MS) {
      context.memory?.write(CONSOLE, NOT_SLOW);
      return verdict(took, 'the console');
    }
    context.memory?.write(CONSOLE, SLOW);
    const seconds = String(Math.round(took / 100) / 10);
    return wasSlow
      ? { state: 'degraded', detail: `the console took ${seconds} s to load, two slow runs in a row` }
      : { state: 'up', detail: `the console took ${seconds} s to load, one slow run` };
  },
};

/** How long the signed-in fleet overview took to show its first ship. */
function overviewTook(context: Context, signal: AbortSignal): Promise<number> {
  return inSession(context, signal, async (page) => {
    let shipTiming: Promise<number | undefined> = Promise.resolve(undefined);
    await openSigned(page, urlOf(context, 'console'), (timing) => { shipTiming = timing; });
    const current = new URL(page.url());
    if (current.origin === new URL(urlOf(context, 'account')).origin && current.pathname === '/account') {
      await page.getByRole('heading', { name: 'Home', exact: true }).waitFor();
      const sections = page.getByRole('region').filter({ has: page.getByRole('heading', { name: /^Your (?:fleets|organisation’s fleets)$/ }) });
      if (await noOpenableFleet(page) || (await sections.count() === 1 && await sections.getByRole('link', { name: /^Open / }).count() === 0 && await sections.getByRole('button', { name: /^Open / }).count() === 0)) {
        throw new NotChecked('the probe account has no openable fleet');
      }
      throw new Failure('the console did not open');
    }
    if (current.origin !== new URL(urlOf(context, 'console')).origin || current.pathname !== '/') {
      throw new Failure('the console did not open');
    }
    await shipsShown(page);
    const took = await shipTiming;
    if (took === undefined) throw new Failure('the page shows no ship');
    return took;
  });
}

/** Gateway and Bridge, 2: signed in, Bridge's first page loads without an error. */
export const bridge: Check<Context> = {
  name: 'Bridge: signed-in first page',
  slug: 'check-bridge',
  cadence: 'fifteen',
  session: 'uses',
  run: (context, signal) => inSession(context, signal, async (page) => verdict(await openSigned(page, `${urlOf(context, 'gateway')}/bridge`), 'Bridge')),
};

/** Aeolus app: signed in, Home and Fleet load without errors, and Fleet shows the probe's ship. */
export const aeolusApp: Check<Context> = {
  name: 'Aeolus app: signed-in pages',
  slug: 'check-app',
  cadence: 'fifteen',
  session: 'uses',
  run: (context, signal) => inSession(context, signal, async (page) => {
    const app = urlOf(context, 'app');
    const me = (await probe(context, signal).call('GET', '/ship/whoami')) as { shipId?: string; name?: string };
    if (!me.shipId || !me.name) {
      throw new Failure('the probe could not be identified');
    }
    try {
      await page.goto(`${app}/sign-in/start`);
      const account = new URL(urlOf(context, 'account')).origin;
      const accountHome = (url: URL): boolean => url.origin === account && url.pathname === '/account';
      const signedIn = (url: URL): boolean => (url.origin === new URL(app).origin && !url.pathname.startsWith('/sign-in')) || accountHome(url);
      // Ordinary browsers advance automatically; the home-screen welcome may still offer Continue.
      try { await page.waitForURL(signedIn, { timeout: 2_000 }); } catch {
        const continueButton = page.getByTestId('sign-in-continue');
        if (await continueButton.isVisible() && await continueButton.isEnabled()) {
          // Automatic navigation can finish between observing and clicking the button.
          await continueButton.click({ timeout: 2_000 }).catch(() => undefined);
        }
      }
      await page.waitForURL(signedIn);
      if (accountHome(new URL(page.url()))) {
        // The gateway sends a signed-in account with no openable fleet back to Account.
        // Require the protected home and positive evidence that no fleet is offered.
        await page.getByRole('heading', { name: 'Home', exact: true }).waitFor();
        if (await noOpenableFleet(page)) throw new NotChecked('the probe account has no openable fleet');
        throw new Failure('the app did not sign the probe in');
      }
    } catch (error) {
      if (error instanceof NotChecked) throw error;
      throw new Failure('the app did not sign the probe in');
    }
    const home = await openSigned(page, `${app}/`);
    const fleet = await openSigned(page, `${app}/fleet`);
    await shipsShown(page);
    if (!(await page.getByTestId('harbour-tile').filter({ hasText: me.name }).first().isVisible())) {
      throw new Failure('the page does not show the probe\'s own ship');
    }
    return verdict(Math.max(home, fleet), 'the app');
  }),
};

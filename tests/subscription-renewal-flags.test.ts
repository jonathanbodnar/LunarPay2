/**
 * The renewal cron (src/app/api/cron/process-subscriptions) must send every
 * card renewal — and every retry of a failed one — to Fortis flagged as a
 * merchant-initiated subscription charge: recurring_flag "yes",
 * initiation_type "M103". If Fortis refuses the flagged request with HTTP 412
 * (validation, no transaction), the renewal is resent once without them.
 * ACH renewals are sent exactly as before.
 *
 * Runs the real route against an in-memory prisma and a recording Fortis
 * client. Needs module mocks (Node >= 22.3); skips otherwise.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const supported = typeof (mock as { module?: unknown }).module === 'function';

type Sub = {
  id: number;
  organizationId: number;
  donorId: number;
  subOrganizationId: null;
  sourceId: number;
  source: 'CC' | 'BNK';
  amount: number;
  frequency: string;
  nextPaymentOn: Date;
  consecutiveFailures: number;
  status: string;
  email: string;
  firstName: string;
  lastName: string;
  givingSource: null;
  template: null;
  isFeeCovered: boolean;
};

type Answer = { status: boolean; transaction?: Record<string, unknown>; message?: string; reasonCode?: string; httpStatus?: number };

const APPROVED: Answer = { status: true, transaction: { id: 'f-1', status_code: 101, reason_code_id: 1000 } };
const DECLINED: Answer = {
  status: false,
  transaction: { id: 'f-2', status_code: 301, reason_code_id: 1500 },
  message: 'Payment declined: DECLINED',
  reasonCode: '1500',
};
const REFUSED_412: Answer = { status: false, message: '"initiation_type" is not allowed', httpStatus: 412 };

const world = {
  subs: [] as Sub[],
  sent: [] as Array<{ fn: 'cc' | 'ach'; body: Record<string, unknown> }>,
  /** Fortis answers in call order; the last one repeats. */
  answers: [APPROVED] as Answer[],
};

function sub(overrides: Partial<Sub>): Sub {
  return {
    id: 1,
    organizationId: 61,
    donorId: 500,
    subOrganizationId: null,
    sourceId: 900,
    source: 'CC',
    amount: 9,
    frequency: 'monthly',
    nextPaymentOn: new Date(Date.now() - 60_000),
    consecutiveFailures: 0,
    status: 'A',
    email: 'pastor@example.org',
    firstName: 'Pat',
    lastName: 'Pastor',
    givingSource: null,
    template: null,
    isFeeCovered: false,
    ...overrides,
  };
}

async function runCron(route: { GET: (r: Request) => Promise<Response> }) {
  world.sent = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  console.error = console.log = console.warn = () => {};
  try {
    const res = await route.GET(new Request('https://app.lunarpay.com/api/cron/process-subscriptions'));
    return { status: res.status, body: (await res.json()) as { results: { successful: number; failed: number } } };
  } finally {
    Object.assign(console, original);
  }
}

test('subscription renewals carry the recurring / merchant-initiated flags', { skip: !supported && 'module mocks need Node >= 22.3' }, async (t) => {
  delete process.env.CRON_SECRET;

  mock.module('next/server', {
    namedExports: { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
  });
  let txId = 7000;
  mock.module('@/lib/prisma', {
    namedExports: {
      prisma: {
        subscription: {
          findMany: async () => world.subs.map((s) => ({ ...s, donor: {}, organization: {} })),
          updateMany: async () => ({ count: 1 }),
          update: async () => ({}),
        },
        organization: {
          findFirst: async () => ({
            id: 61,
            userId: 1,
            name: 'Aligned',
            webhookUrl: null,
            webhookSecret: null,
            fortisOnboarding: { authUserId: 'fortis-user', authUserApiKey: 'fortis-key' },
          }),
        },
        source: { findFirst: async () => ({ id: 900, fortisWalletId: '0000000000000000000000aa', isActive: true }) },
        transaction: { create: async () => ({ id: BigInt(++txId) }), update: async () => ({}) },
        transactionFund: { findFirst: async () => null, create: async () => ({}) },
        donor: { update: async () => ({}) },
      },
    },
  });
  const answer = () => world.answers[Math.min(world.sent.length - 1, world.answers.length - 1)];
  mock.module('@/lib/fortis/client', {
    namedExports: {
      createFortisClient: () => ({
        processCreditCardSale: async (body: Record<string, unknown>) => (world.sent.push({ fn: 'cc', body: { ...body } }), answer()),
        processACHDebit: async (body: Record<string, unknown>) => (world.sent.push({ fn: 'ach', body: { ...body } }), answer()),
      }),
    },
  });
  mock.module('@/lib/email', {
    namedExports: {
      sendSubscriptionRecurringPaymentReceipt: async () => true,
      sendPaymentFailedEmail: async () => true,
      sendSubscriptionCancelledEmail: async () => true,
    },
  });
  mock.module('@/lib/webhook', { namedExports: { deliverWebhook: async () => {} } });

  const route = (await import('@/app/api/cron/process-subscriptions/route')) as unknown as {
    GET: (r: Request) => Promise<Response>;
  };

  await t.test('a card renewal is sent as recurring_flag "yes", initiation_type "M103"', async () => {
    world.subs = [sub({ id: 1 })];
    world.answers = [APPROVED];
    const { status, body } = await runCron(route);
    assert.equal(status, 200);
    assert.equal(body.results.successful, 1);
    assert.equal(world.sent.length, 1);
    const [{ fn, body: sent }] = world.sent;
    assert.equal(fn, 'cc');
    assert.equal(sent.recurring_flag, 'yes');
    assert.equal(sent.initiation_type, 'M103');
    // The fields the cron already sent are unchanged.
    assert.equal(sent.transaction_amount, 900);
    assert.equal(sent.token_id, '0000000000000000000000aa');
    assert.equal(sent.transaction_c2, String(txId));
    assert.match(String(sent.transaction_c1), new RegExp(`^L-${txId}-\\d+$`));
    assert.deepEqual(Object.keys(sent).sort(), [
      'initiation_type',
      'recurring_flag',
      'token_id',
      'transaction_amount',
      'transaction_c1',
      'transaction_c2',
    ]);
  });

  await t.test('a retry of a failed card renewal carries the same flags, and so does a decline', async () => {
    world.subs = [sub({ id: 2, consecutiveFailures: 2 })];
    world.answers = [DECLINED];
    const { body } = await runCron(route);
    assert.equal(body.results.failed, 1);
    assert.equal(world.sent.length, 1);
    assert.equal(world.sent[0].fn, 'cc');
    assert.equal(world.sent[0].body.recurring_flag, 'yes');
    assert.equal(world.sent[0].body.initiation_type, 'M103');
  });

  await t.test('Fortis refusing the flags (HTTP 412, no transaction) resends the renewal once, exactly as before', async () => {
    world.subs = [sub({ id: 4 })];
    world.answers = [REFUSED_412, APPROVED];
    const { body } = await runCron(route);
    assert.equal(body.results.successful, 1);
    assert.equal(world.sent.length, 2);
    assert.equal(world.sent[0].body.initiation_type, 'M103');
    assert.deepEqual(Object.keys(world.sent[1].body).sort(), [
      'token_id',
      'transaction_amount',
      'transaction_c1',
      'transaction_c2',
    ]);
    // Same charge, same references — only the two flags are dropped.
    const first = { ...world.sent[0].body };
    delete first.recurring_flag;
    delete first.initiation_type;
    assert.deepEqual(world.sent[1].body, first);
  });

  await t.test('a second 412 is a failure, not a loop; other errors and declines are never resent', async () => {
    world.subs = [sub({ id: 5 })];
    world.answers = [REFUSED_412, REFUSED_412];
    let { body } = await runCron(route);
    assert.equal(body.results.failed, 1);
    assert.equal(world.sent.length, 2);

    world.subs = [sub({ id: 6 })];
    world.answers = [{ status: false, message: 'timeout of 60000ms exceeded' }];
    ({ body } = await runCron(route));
    assert.equal(body.results.failed, 1);
    assert.equal(world.sent.length, 1);

    world.subs = [sub({ id: 7 })];
    world.answers = [{ ...DECLINED, httpStatus: 412 }];
    ({ body } = await runCron(route));
    assert.equal(world.sent.length, 1);
  });

  await t.test('an ACH renewal is sent exactly as before, with no card flags', async () => {
    world.subs = [sub({ id: 3, source: 'BNK' })];
    world.answers = [APPROVED];
    await runCron(route);
    assert.equal(world.sent.length, 1);
    assert.equal(world.sent[0].fn, 'ach');
    assert.deepEqual(Object.keys(world.sent[0].body).sort(), [
      'token_id',
      'transaction_amount',
      'transaction_c1',
      'transaction_c2',
    ]);
  });
});

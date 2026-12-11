import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { createFortisClient } from '@/lib/fortis/client';
import { SUBSCRIPTION_RENEWAL_CARD_FLAGS } from '@/lib/fortis/stored-credential';
import { dollarsToCents, calculateFee } from '@/lib/utils';
import {
  sendSubscriptionRecurringPaymentReceipt,
  sendPaymentFailedEmail,
  sendSubscriptionCancelledEmail,
} from '@/lib/email';
import { deliverWebhook } from '@/lib/webhook';

// Admin key for manual triggering (must be set via environment variable)
const ADMIN_TRIGGER_KEY = process.env.CRON_ADMIN_KEY;

// Auto-cancel a subscription after this many *consecutive* failed charges.
// Successes reset the counter to 0, so a long-running healthy sub never gets
// killed by sporadic declines — only by sustained payment failure (typical
// cause: card cancelled, account closed, or a hard block on the Fortis side).
const MAX_CONSECUTIVE_FAILURES = 4;

/**
 * Cron job to process recurring subscriptions
 * Should be called daily via Railway Cron or external cron service
 * 
 * Configure in Railway Dashboard:
 * - Service Settings > Cron Jobs > Add Job
 * - Schedule: "0 2 * * *" (2 AM UTC daily)
 * - Endpoint: GET /api/cron/process-subscriptions
 * 
 * Or use an external cron service like cron-job.org, Vercel Cron, etc.
 * 
 * Manual trigger: Add ?admin_key=YOUR_ADMIN_PASSWORD to bypass auth
 * 
 * @version 2.0.1 - Fixed build cache issue
 */

// Allow both GET (for easier testing/external cron) and POST
export async function GET(request: Request) {
  return processSubscriptions(request);
}

export async function POST(request: Request) {
  return processSubscriptions(request);
}

async function processSubscriptions(request: Request) {
  console.log('[CRON] Process subscriptions started at:', new Date().toISOString());
  
  try {
    // Verify cron secret for security (optional - skip if not set)
    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;
    
    // Also check for Vercel cron header
    const vercelCronHeader = request.headers.get('x-vercel-cron');
    
    // Check for admin trigger (query param with admin secret)
    const url = new URL(request.url);
    const adminTrigger = url.searchParams.get('admin_key');
    const isAdminTrigger = ADMIN_TRIGGER_KEY && adminTrigger === ADMIN_TRIGGER_KEY;
    
    if (cronSecret && !vercelCronHeader && !isAdminTrigger && authHeader !== `Bearer ${cronSecret}`) {
      console.log('[CRON] Unauthorized attempt');
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const now = new Date();
    // Set to end of today to catch all due subscriptions
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    console.log('[CRON] Looking for subscriptions due on or before:', endOfToday.toISOString());

    // Get all active subscriptions due today or earlier
    const subscriptions = await prisma.subscription.findMany({
      where: {
        status: 'A',
        nextPaymentOn: {
          lte: endOfToday,
        },
      },
      include: {
        donor: true,
        organization: true,
      },
    });

    console.log('[CRON] Found', subscriptions.length, 'subscriptions to process');

    const results = {
      total: subscriptions.length,
      successful: 0,
      failed: 0,
      skipped: 0,
      details: [] as any[],
    };

    for (const subscription of subscriptions) {
      console.log(`[CRON] Processing subscription ${subscription.id} for ${subscription.email}`);

      // Atomically claim by advancing nextPaymentOn — prevents double-charging if two crons overlap
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const claimed = await prisma.subscription.updateMany({
        where: { id: subscription.id, status: 'A', nextPaymentOn: { lte: endOfToday } },
        data: { nextPaymentOn: tomorrow },
      });
      if (claimed.count === 0) {
        console.log(`[CRON] Subscription ${subscription.id} already claimed by another process — skipping`);
        results.skipped++;
        continue;
      }

      try {
        // Get organization with Fortis credentials and webhook config
        const organization = await prisma.organization.findFirst({
          where: { id: subscription.organizationId },
          include: {
            fortisOnboarding: true,
          },
        });

        if (!organization?.fortisOnboarding?.authUserId) {
          console.log(`[CRON] Skipping subscription ${subscription.id} - no Fortis credentials`);
          results.skipped++;
          results.details.push({
            subscriptionId: subscription.id,
            status: 'skipped',
            reason: 'No Fortis credentials',
          });
          continue;
        }

        // Get payment source (saved card/bank)
        const source = await prisma.source.findFirst({
          where: {
            id: subscription.sourceId,
            isActive: true,
          },
        });

        if (!source) {
          console.log(`[CRON] Skipping subscription ${subscription.id} - no active payment source`);
          results.skipped++;
          results.details.push({
            subscriptionId: subscription.id,
            status: 'skipped',
            reason: 'No active payment source',
          });
          continue;
        }
        
        console.log(`[CRON] Processing $${subscription.amount} charge for subscription ${subscription.id}`);

        // Calculate fee
        const feePercentage = 0.023;
        const feeFixed = 0.30;
        const fee = calculateFee(Number(subscription.amount), feePercentage, feeFixed);
        const netAmount = Number(subscription.amount) - fee;

        // Create transaction record
        const transaction = await prisma.transaction.create({
          data: {
            userId: organization.userId,
            donorId: subscription.donorId,
            organizationId: subscription.organizationId,
            subOrganizationId: subscription.subOrganizationId,
            totalAmount: subscription.amount,
            subTotalAmount: netAmount,
            fee,
            firstName: subscription.firstName,
            lastName: subscription.lastName,
            email: subscription.email,
            source: subscription.source,
            status: 'N',
            transactionType: 'Donation',
            givingSource: subscription.givingSource,
            template: subscription.template,
            isFeeCovered: subscription.isFeeCovered,
            subscriptionId: subscription.id,
          },
        });

        // Get fund allocation
        const fundAllocation = await prisma.transactionFund.findFirst({
          where: { subscriptionId: subscription.id },
        });

        if (fundAllocation) {
          await prisma.transactionFund.create({
            data: {
              transactionId: transaction.id,
              fundId: fundAllocation.fundId,
              amount: subscription.amount,
              fee,
              net: netAmount,
            },
          });
        }

        // Process payment with Fortis
        const fortisClient = createFortisClient(
          process.env.FORTIS_ENVIRONMENT as 'sandbox' | 'production',
          organization.fortisOnboarding.authUserId,
          organization.fortisOnboarding.authUserApiKey!
        );

        const amountInCents = dollarsToCents(Number(subscription.amount));
        const systemLetterId = 'L';
        const transactionC1 = `${systemLetterId}-${transaction.id}-${Date.now()}`;

        // Note: client_customer_id is not allowed by Fortis API, removed from request
        // Card renewals (and the next-day retries of a failed one, which come
        // through this same loop) go out flagged as merchant-initiated
        // subscription charges — see lib/fortis/stored-credential.ts.
        const result = subscription.source === 'CC'
          ? await fortisClient.processCreditCardSale({
              transaction_amount: amountInCents,
              token_id: source.fortisWalletId,
              transaction_c1: transactionC1,
              transaction_c2: transaction.id.toString(),
              ...SUBSCRIPTION_RENEWAL_CARD_FLAGS,
            })
          : await fortisClient.processACHDebit({
              transaction_amount: amountInCents,
              token_id: source.fortisWalletId,
              transaction_c1: transactionC1,
              transaction_c2: transaction.id.toString(),
            });

        // Update transaction with result
        if (result.status) {
          console.log(`[CRON] Subscription ${subscription.id} payment successful, transaction ${transaction.id}`);
          
          await prisma.transaction.update({
            where: { id: transaction.id },
            data: {
              status: 'P',
              fortisTransactionId: result.transaction?.id,
              requestResponse: JSON.stringify(result),
            },
          });

          // Update donor totals
          await prisma.donor.update({
            where: { id: subscription.donorId },
            data: {
              amountAcum: { increment: Number(subscription.amount) },
              feeAcum: { increment: fee },
              netAcum: { increment: netAmount },
            },
          });

          // Calculate next payment date
          let nextPaymentDate = new Date(subscription.nextPaymentOn!);
          switch (subscription.frequency) {
            case 'weekly':
            case 'W':
              nextPaymentDate.setDate(nextPaymentDate.getDate() + 7);
              break;
            case 'monthly':
            case 'M':
              nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 1);
              break;
            case 'quarterly':
            case 'Q':
              nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 3);
              break;
            case 'yearly':
            case 'Y':
              nextPaymentDate.setFullYear(nextPaymentDate.getFullYear() + 1);
              break;
            default:
              // Default to monthly
              nextPaymentDate.setMonth(nextPaymentDate.getMonth() + 1);
          }

          console.log(`[CRON] Subscription ${subscription.id} next payment: ${nextPaymentDate.toISOString()}`);

          // Update subscription — successful charge resets consecutive-fail counter.
          await prisma.subscription.update({
            where: { id: subscription.id },
            data: {
              nextPaymentOn: nextPaymentDate,
              lastPaymentOn: new Date(),
              successTrxns: { increment: 1 },
              consecutiveFailures: 0,
            },
          });

          // Send receipt email
          try {
            await sendSubscriptionRecurringPaymentReceipt({
              customerName: `${subscription.firstName} ${subscription.lastName}`,
              customerEmail: subscription.email,
              amount: Number(subscription.amount),
              fee: subscription.isFeeCovered ? fee : 0,
              organizationName: organization.name,
              frequency: subscription.frequency,
              nextPaymentDate: nextPaymentDate.toLocaleDateString('en-US', { 
                year: 'numeric', 
                month: 'long', 
                day: 'numeric' 
              }),
              transactionId: transaction.id.toString(),
            });
            console.log(`[CRON] Receipt email sent for subscription ${subscription.id}`);
          } catch (emailError) {
            console.error(`[CRON] Failed to send receipt email for subscription ${subscription.id}:`, emailError);
          }

          // Outbound webhook — awaited: the cron process exits when the loop
          // ends, and an un-awaited fetch is killed with it (deliveries were
          // silently lost for months this way).
          await deliverWebhook(
            organization.webhookUrl,
            organization.webhookSecret,
            'payment.succeeded',
            organization.id,
            {
              subscription_id: subscription.id,
              transaction_id: transaction.id.toString(),
              customer_id: subscription.donorId,
              customer_email: subscription.email,
              amount_cents: amountInCents,
              currency: 'USD',
              payment_method: subscription.source === 'CC' ? 'cc' : 'ach',
              fortis_transaction_id: result.transaction?.id || null,
              next_payment_date: nextPaymentDate.toISOString(),
            },
          );

          results.successful++;
          results.details.push({
            subscriptionId: subscription.id,
            status: 'success',
            transactionId: Number(transaction.id),
            amount: Number(subscription.amount),
            nextPayment: nextPaymentDate.toISOString(),
          });
        } else {
          console.log(`[CRON] Subscription ${subscription.id} payment FAILED:`, result.message);
          await prisma.transaction.update({
            where: { id: transaction.id },
            data: {
              status: 'N',
              requestResponse: JSON.stringify(result),
            },
          });

          // Update fail counters. Track consecutive failures separately from
          // lifetime fail count — the consecutive counter is what drives
          // auto-cancellation, and it resets every time a charge succeeds
          // (handled in the success branch above).
          const newConsecutive = (subscription.consecutiveFailures ?? 0) + 1;
          const willCancel = newConsecutive >= MAX_CONSECUTIVE_FAILURES;

          await prisma.subscription.update({
            where: { id: subscription.id },
            data: {
              failTrxns: { increment: 1 },
              consecutiveFailures: newConsecutive,
              ...(willCancel ? { status: 'D', cancelledAt: new Date() } : {}),
            },
          });

          // Notify the customer about the failed charge so they can update
          // their payment method before they get auto-cancelled. Best-effort —
          // never block the cron loop on email failure.
          const portalBase =
            process.env.NEXT_PUBLIC_APP_URL || 'https://app.lunarpay.com';
          try {
            await sendPaymentFailedEmail({
              customerEmail: subscription.email,
              customerName: `${subscription.firstName} ${subscription.lastName}`.trim(),
              organizationName: organization.name,
              organizationId: organization.id,
              amount: `$${Number(subscription.amount).toFixed(2)}`,
              reason: result.message || 'Payment was declined.',
              updatePaymentUrl: `${portalBase}/portal`,
            });
          } catch (emailError) {
            console.error(
              `[CRON] Failed to send payment-failed email for subscription ${subscription.id}:`,
              emailError
            );
          }

          // Outbound webhook for payment failure — awaited (see success path)
          await deliverWebhook(
            organization.webhookUrl,
            organization.webhookSecret,
            'payment.failed',
            organization.id,
            {
              subscription_id: subscription.id,
              transaction_id: transaction.id.toString(),
              customer_id: subscription.donorId,
              customer_email: subscription.email,
              amount_cents: amountInCents,
              currency: 'USD',
              payment_method: subscription.source === 'CC' ? 'cc' : 'ach',
              error: result.message || 'Payment declined',
              consecutive_failures: newConsecutive,
              auto_cancelled: willCancel,
            },
          );

          // If we just auto-cancelled, send a separate cancellation notice.
          if (willCancel) {
            console.log(
              `[CRON] Subscription ${subscription.id} auto-cancelled after ${newConsecutive} consecutive failures`
            );
            try {
              await sendSubscriptionCancelledEmail(
                subscription.email,
                `${subscription.firstName} ${subscription.lastName}`.trim(),
                organization.name,
                undefined,
                undefined,
                organization.id
              );
            } catch (emailError) {
              console.error(
                `[CRON] Failed to send cancellation email for subscription ${subscription.id}:`,
                emailError
              );
            }
            // Outbound webhook for auto-cancellation — awaited (see above)
            await deliverWebhook(
              organization.webhookUrl,
              organization.webhookSecret,
              'subscription.cancelled',
              organization.id,
              {
                subscription_id: subscription.id,
                customer_id: subscription.donorId,
                customer_email: subscription.email,
                reason: `Auto-cancelled after ${newConsecutive} consecutive payment failures`,
                consecutive_failures: newConsecutive,
              },
            );
          }

          results.failed++;
          results.details.push({
            subscriptionId: subscription.id,
            status: willCancel ? 'failed_and_cancelled' : 'failed',
            error: result.message,
            consecutiveFailures: newConsecutive,
          });
        }
      } catch (error) {
        console.error(`Subscription ${subscription.id} processing error:`, error);
        results.failed++;
        results.details.push({
          subscriptionId: subscription.id,
          status: 'error',
          error: (error as Error).message,
        });
      }
    }

    return NextResponse.json({
      status: 'completed',
      results,
    });
  } catch (error) {
    console.error('Process subscriptions error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}


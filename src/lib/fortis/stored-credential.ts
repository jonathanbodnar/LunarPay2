// Card-network stored-credential flags for subscription renewals.
//
// Until this file existed, the renewal cron charged saved cards through
// POST /v1/transactions/cc/sale/token with no recurring indicator at all, so
// Fortis recorded every renewal with `recurring_flag: "no"`. The issuer then
// sees a card-not-present charge with no cardholder present and no sign of a
// subscription agreement, not a recurring payment on a stored card.
//
// Fortis API reference (docs.fortis.tech, "V1 Transactions Cc Sale Token
// Request"):
//   recurring_flag   schema RecurringFlag, enum ["yes", "no", "installment"]
//   initiation_type  schema InitiationType, enum ["C101", "C102", "C103",
//                    "C104", "M101", "M102", "M103", "M104", "M205", "M206",
//                    "M207", "M208"] (Fortis' own example value: "M103")
//
// Fortis gives no meanings for the initiation codes. They are the Mastercard
// AN 5524 cardholder-/merchant-initiated transaction indicators; the first
// letter says who initiated it (C = cardholder, M = merchant):
//   M103 "Subscription. A transaction made pursuant to an agreement between a
//        cardholder and a merchant" for a fixed amount at a fixed interval.
//   C103 "Subscription. Cardholder agrees to store the credentials on file and
//        initiates a first transaction in a series".
//
// A failed renewal is retried by the same cron on the following days, and that
// retry is still a subscription instalment, so it carries M103 as well (M208
// "Resubmission" is for goods or services already delivered, not dunning).
//
// The sale-by-token request has no field for the original or network
// transaction id. Fortis only takes previous_transaction_id on the
// /cc/sale/prev-trxn endpoint (as the payment source) and on token creation,
// so any link to the first transaction lives on the Fortis token itself.
//
// Cards only. The ACH debit request has no initiation_type, and ACH renewals
// were not the ones being declined.

import type { FortisClient } from '@/lib/fortis/client';
import type { CreditCardSaleData } from '@/types/fortis';

/** Added to every card charge the subscription renewal cron makes, retries included. */
export const SUBSCRIPTION_RENEWAL_CARD_FLAGS = {
  recurring_flag: 'yes',
  initiation_type: 'M103',
} as const satisfies Pick<CreditCardSaleData, 'recurring_flag' | 'initiation_type'>;

type SaleResult = Awaited<ReturnType<FortisClient['processCreditCardSale']>>;

/**
 * Charge one card renewal with the recurring flags.
 *
 * Safety net while the flags are new: Fortis answers a request it refuses to
 * process with HTTP 412 "Precondition Failed" (its documented validation
 * error, e.g. detail "\"fieldName\" is required") and creates no transaction.
 * If the flagged request gets that answer, the same renewal is sent once more
 * exactly as before this change, so a location that refused the flags is no
 * worse off than yesterday. A decline comes back as a processed transaction
 * (this client reads declines from the 2xx body), so it is never resent and a
 * declined card is not tried twice in one night.
 */
export async function chargeSubscriptionRenewalCard(
  client: Pick<FortisClient, 'processCreditCardSale'>,
  sale: CreditCardSaleData,
): Promise<SaleResult> {
  const flagged = await client.processCreditCardSale({ ...sale, ...SUBSCRIPTION_RENEWAL_CARD_FLAGS });
  if (flagged.status || flagged.transaction || flagged.httpStatus !== 412) return flagged;

  console.warn(
    '[Fortis CC Sale] Fortis refused the renewal with recurring flags (HTTP 412); resending without them:',
    flagged.message,
  );
  return client.processCreditCardSale(sale);
}

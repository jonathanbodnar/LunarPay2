// Fortis API Types
// Based on Fortis API v1 documentation and current LunarPay implementation

export interface FortisConfig {
  environment: 'sandbox' | 'production';
  developerId: string;
  userId: string;
  userApiKey: string;
}

// Merchant Onboarding Types
// Fields allowed by Fortis API for pre-filling MPA form
export interface MerchantOnboardingData {
  // Primary Principal (Owner) - Required
  primary_principal: {
    first_name: string;
    last_name: string;
    phone_number: string;
    // Optional owner details to pre-fill MPA
    title?: string; // Job title (e.g., "Owner", "CEO")
    ownership_percent?: number; // 1-100
    date_of_birth?: string; // YYYY-MM-DD format
    // Owner's home address
    address_line_1?: string;
    address_line_2?: string;
    city?: string;
    state_province?: string;
    postal_code?: string;
    // NOTE: email, country, SSN are collected by Fortis in their secure MPA form
  };
  
  // Business contact email
  email: string;
  
  // Business names
  dba_name: string;
  legal_name: string;
  
  // Business details
  template_code: string;
  website: string;
  fed_tax_id?: string; // Federal Tax ID / EIN
  ownership_type?: 'llc' | 'llp' | 'corporation' | 'sole_proprietorship' | 'partnership' | 'non_profit';
  business_category?: string; // MCC code or category
  
  // Volume estimates (ranges 1-7 for volume/ticket, dollar amount for high ticket)
  cc_average_ticket_range?: number; // 1-7
  cc_monthly_volume_range?: number; // 1-7
  cc_high_ticket?: number;          // 0-30000 dollars
  ec_average_ticket_range?: number; // 1-7
  ec_monthly_volume_range?: number; // 1-7
  ec_high_ticket?: number;          // 0-30000 dollars

  // Transaction entry method percentages (must sum to 100)
  swiped_percent?: number;
  keyed_percent?: number;
  ecommerce_percent?: number;

  // Business location (country not allowed via API)
  location: {
    address_line_1: string;
    address_line_2?: string;
    city: string;
    state_province: string;
    postal_code: string;
    phone_number: string;
  };
  
  // Application delivery method. Always 'link_full_page': Fortis's ClearApp MPA is a
  // cookie-session app and Safari blocks third-party cookies in cross-site iframes, so
  // 'link_iframe' renders blank there. Open the returned app_link top-level (new tab).
  app_delivery: 'link_iframe' | 'link_full_page';
  
  // Bank accounts - primary for deposits, alt for fees/adjustments
  bank_account: {
    routing_number: string;
    account_number: string;
    account_holder_name: string;
  };
  alt_bank_account: {
    routing_number: string;
    account_number: string;
    account_holder_name: string;
    deposit_type: 'fees_adjustments'; // Required - indicates this account is for fees/adjustments
  };
  
  // Contact information. Per Fortis's v1OnboardingRequest spec, contact.email
  // IS accepted and pre-fills the MPA form's contact email.
  contact: {
    first_name?: string;
    last_name?: string;
    email?: string;
    phone_number: string;
  };
  
  // Client reference ID (our organization ID)
  client_app_id: string;
}

export interface OnboardingResponse {
  type: 'Onboarding' | 'Error';
  data?: {
    primary_principal: {
      first_name: string;
    };
    template_code: string;
    email: string;
    dba_name: string;
    client_app_id: string;
    app_link: string;
  };
  detail?: string;
}

// Transaction Intention Types
export interface TransactionIntentionData {
  location_id: string;
  contact_id?: string;
  product_transaction_id?: string;
  action: 'sale' | 'avsonly' | 'authonly' | 'tokenization' | 'refund' | null;
  amount?: number; // in cents, required for 'sale'
  save_account?: boolean; // Whether to save the payment method for future use
  // Which rails Elements offers. Omitted: every product on the location (Elements
  // then defaults to the card tab). One entry: only that rail. See
  // lib/fortis/intention-methods.ts for the source.
  methods?: Array<{ type: 'cc' | 'ach'; product_transaction_id: string }>;
}

export interface TransactionIntentionResponse {
  data: {
    client_token: string;
  };
}

// Transaction Types
/** Fortis `recurring_flag` (schema RecurringFlag): enum ["yes", "no", "installment"]. */
export type FortisRecurringFlag = 'yes' | 'no' | 'installment';

/**
 * Fortis `initiation_type` (schema InitiationType). Fortis lists the values
 * without meanings; they are the Mastercard AN 5524 cardholder-initiated (C…)
 * and merchant-initiated (M…) transaction indicators, e.g. C103 = cardholder
 * starts a subscription and stores the card, M103 = merchant charges a
 * subscription instalment on the stored card. See lib/fortis/stored-credential.ts.
 */
export type FortisInitiationType =
  | 'C101' | 'C102' | 'C103' | 'C104'
  | 'M101' | 'M102' | 'M103' | 'M104'
  | 'M205' | 'M206' | 'M207' | 'M208';

export interface CreditCardSaleData {
  transaction_amount: number; // in cents
  token_id: string; // saved wallet/token ID
  location_id?: string; // merchant location ID
  transaction_c1?: string; // custom field 1
  transaction_c2?: string; // custom field 2
  recurring_flag?: FortisRecurringFlag;
  initiation_type?: FortisInitiationType;
}

export interface ACHDebitData {
  transaction_amount: number; // in cents
  token_id: string;
  location_id?: string; // merchant location ID
  client_customer_id?: string;
  transaction_c1?: string;
  transaction_c2?: string;
}

export interface TransactionResponse {
  data: {
    id: string; // Fortis transaction ID
    status_code: number;
    reason_code_id: number;
    transaction_amount: number;
    auth_amount: number;
    transaction_batch_id?: string;
    created_ts: number;
    reason_code?: string;
    /** Echo of the recurring indicator Fortis recorded ("yes" | "no" | "installment"). */
    recurring_flag?: string | null;
    // Token fields (returned when save_account: true)
    token_id?: string;
    account_vault_id?: string;
    // Card details
    last_four?: string;
    account_holder_name?: string;
    account_type?: string;
    payment_method?: string;
    exp_date?: string;
    first_six?: string;
  };
}

// Account Vault Types (save card without charging)
export interface AccountVaultCreateData {
  location_id: string;
  payment_method: 'cc' | 'ach';
  account_holder_name?: string;
  // Ticket ID from Fortis Elements ticket intention — tokenizes without charging
  ticket_id?: string;
  // Alternatively provide raw card data (less PCI-friendly)
  account_number?: string;
  exp_date?: string;
  // For ACH
  routing_number?: string;
  account_type?: 'checking' | 'savings';
  // Custom fields
  accountvault_c1?: string;
  accountvault_c2?: string;
}

export interface AccountVaultResponse {
  data: {
    id: string;
    payment_method: string;
    account_holder_name: string;
    first_six: string;
    last_four: string;
    exp_date: string;
    account_type: string;
    active: boolean;
    location_id: string;
    contact_id: string | null;
    created_ts: number;
  };
}

// Refund Types
export interface RefundData {
  transaction_amount: number; // in cents
}

export interface RefundResponse {
  data: {
    id: string;
    status_code: number;
    transaction_amount: number;
    type_id: string;
  };
}

// Webhook Types
export interface FortisWebhookPayload {
  client_app_id: string;
  stage?: 'sandbox' | 'production';

  // Merchant credentials (present on approval)
  users?: Array<{
    user_id: string;
    user_api_key: string;
    location_id?: string;
    locations?: Array<{
      id: string;
      name?: string;
    }>;
  }>;

  // Top-level location_id (Fortis sends this directly)
  location_id?: string;

  // Top-level locations array (Fortis v1+ format, may contain product_transactions)
  locations?: Array<{
    id: string;
    name?: string;
    product_transactions?: Array<{
      id: string;
      payment_method: string; // 'cc' or 'ach'
    }>;
  }>;

  // Top-level product_transactions array (Fortis classic format from old EpicPay API)
  product_transactions?: Array<{
    id: string;
    payment_method: string; // 'cc' or 'ach'
  }>;

  // Singular fallback
  product_transaction_id?: string;

  // Status (present on pended/approved/declined webhooks)
  status?: {
    response_code?: string; // 'approved', 'pended', 'declined'
    reason_code?: string;
    reason_text?: string;
  };
}

// Reason Codes
export const FORTIS_REASON_CODES: Record<string, string> = {
  '0': 'N/A',
  '1000': 'CC - Approved / ACH - Accepted',
  '1001': 'AuthCompleted',
  '1002': 'Forced',
  '1003': 'AuthOnly Declined',
  '1500': 'Generic Decline',
  '1510': 'Call',
  '1520': 'Pickup Card',
  '1616': 'NSF',
  '1622': 'Card Expired',
  '1625': 'Card Not Permitted',
  '1626': 'Trans Not Permitted',
  '1660': 'Bank Account Error, please delete and re-add Token',
  '2101': 'Insufficient funds',
  '2102': 'Bank account closed',
  '2103': 'No bank account/unable to locate account',
  '2104': 'Invalid bank account number',
  '2107': 'Authorization revoked by customer',
  '2108': 'Payment stopped',
  // Add more as needed
};

// Payment Source Types
export type PaymentSource = 'CC' | 'BNK';
export type PaymentMethod = 'credit_card' | 'echeck' | 'wallet';
export type TransactionStatus = 'P' | 'N' | 'R'; // Pending/Success, Failed, Refunded
export type ACHStatus = 'W' | 'P' | 'F'; // Waiting, Processed, Failed


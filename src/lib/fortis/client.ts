// Fortis Payment Processor Client
// Implements all 5 Fortis API endpoints used in LunarPay

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  FortisConfig,
  MerchantOnboardingData,
  OnboardingResponse,
  TransactionIntentionData,
  TransactionIntentionResponse,
  CreditCardSaleData,
  ACHDebitData,
  TransactionResponse,
  RefundData,
  RefundResponse,
  FORTIS_REASON_CODES,
} from '@/types/fortis';

/** A user record as returned by GET /v1/users (API key intentionally omitted — Fortis masks it). */
export interface FortisUserRecord {
  id: string;
  username: string;
  email: string;
  primaryLocationId: string | null;
  userTypeCode: number | null;
  /** 1 = active, 0 = deleted/disabled */
  statusCode: number | null;
  /** Unix seconds */
  createdTs: number | null;
}

export class FortisClient {
  private client: AxiosInstance;
  private developerId: string;
  private userId: string;
  private userApiKey: string;
  private environment: 'sandbox' | 'production';

  constructor(config: FortisConfig) {
    // Trim all credentials to remove any whitespace
    this.developerId = config.developerId.trim();
    this.userId = config.userId.trim();
    this.userApiKey = config.userApiKey.trim();
    this.environment = config.environment;

    const baseURL =
      config.environment === 'production'
        ? 'https://api.fortis.tech/v1/'
        : 'https://api.sandbox.fortis.tech/v1/';

    this.client = axios.create({
      baseURL,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'developer-id': this.developerId,
        'user-id': this.userId,
        'user-api-key': this.userApiKey,
      },
      timeout: 60000, // 60 seconds (refunds can be slow)
    });

    // Add request/response interceptors for logging
    this.setupInterceptors();
  }

  private setupInterceptors() {
    // Request interceptor
    this.client.interceptors.request.use(
      (config) => {
        if (process.env.NODE_ENV === 'development') {
          // Mask credentials for logging (show first 4 and last 4 chars)
          const maskCredential = (cred: string) => {
            if (!cred || cred.length <= 8) return '***';
            return `${cred.substring(0, 4)}...${cred.substring(cred.length - 4)}`;
          };
          
          console.log('[Fortis Request]', {
            method: config.method?.toUpperCase(),
            url: config.url,
            headers: {
              'developer-id': maskCredential(config.headers['developer-id'] as string),
              'user-id': maskCredential(config.headers['user-id'] as string),
              'user-api-key': maskCredential(config.headers['user-api-key'] as string),
            },
            data: config.data,
          });
        }
        return config;
      },
      (error) => {
        console.error('[Fortis Request Error]', error);
        return Promise.reject(error);
      }
    );

    // Response interceptor
    this.client.interceptors.response.use(
      (response) => {
        if (process.env.NODE_ENV === 'development') {
          console.log('[Fortis Response]', {
            status: response.status,
            data: response.data,
          });
        }
        return response;
      },
      (error: AxiosError) => {
        console.error('[Fortis Response Error]', {
          status: error.response?.status,
          data: error.response?.data,
        });
        return Promise.reject(error);
      }
    );
  }

  // Update credentials (used for merchant-specific operations)
  updateCredentials(userId: string, userApiKey: string) {
    this.userId = userId.trim();
    this.userApiKey = userApiKey.trim();
    this.client.defaults.headers['user-id'] = this.userId;
    this.client.defaults.headers['user-api-key'] = this.userApiKey;
  }

  /**
   * 1. MERCHANT ONBOARDING
   * POST /v1/onboarding
   * 
   * Creates a new merchant account in Fortis
   */
  async onboardMerchant(data: MerchantOnboardingData): Promise<{
    status: boolean;
    result?: OnboardingResponse;
    message?: string;
  }> {
    try {
      const response = await this.client.post<OnboardingResponse>('onboarding', data);

      if (response.data.type === 'Error') {
        return {
          status: false,
          result: response.data,
          message: response.data.detail || 'Onboarding failed',
        };
      }

      return {
        status: true,
        result: response.data,
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * GET MERCHANT APPLICATION STATUS
   * GET /v1/onboarding/{client_app_id}
   * 
   * Retrieves the current status of a merchant onboarding application
   */
  async getOnboardingStatus(clientAppId: string): Promise<{
    status: boolean;
    data?: {
      id: string;
      client_app_id: string;
      status: string;
      status_message?: string;
      users?: Array<{
        user_id: string;
        user_api_key: string;
        location_id?: string;
        locations?: Array<{ id: string }>;
      }>;
      locations?: Array<{
        id: string;
        product_transactions?: Array<{ id: string }>;
      }>;
    };
    message?: string;
  }> {
    try {
      const response = await this.client.get(`onboarding/${clientAppId}`);
      
      if (response.data?.data) {
        return {
          status: true,
          data: response.data.data,
        };
      }
      
      return {
        status: false,
        message: 'No data returned from Fortis',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 2. TRANSACTION INTENTION (Elements)
   * POST /v1/elements/transaction/intention
   * 
   * Generates a client token for Fortis Elements payment form
   */
  async createTransactionIntention(
    data: TransactionIntentionData
  ): Promise<{
    status: boolean;
    clientToken?: string;
    message?: string;
  }> {
    try {
      // Validate amount for sale action
      if (data.action === 'sale') {
        if (!data.amount || !Number.isInteger(data.amount)) {
          return {
            status: false,
            message: 'Amount is required and must be an integer (in cents)',
          };
        }
      }

      const response = await this.client.post<TransactionIntentionResponse>(
        'elements/transaction/intention',
        data
      );

      if (response.data.data?.client_token) {
        return {
          status: true,
          clientToken: response.data.data.client_token,
        };
      }

      return {
        status: false,
        message: 'Failed to create transaction intention',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 2B. TICKET INTENTION (Elements)
   * POST /v1/elements/ticket/intention
   * 
   * Generates a client token for Fortis Elements to collect card data
   * WITHOUT processing a payment. Used for recurring/subscription flows.
   * After Elements returns ticket_id, call processTicketSale to charge.
   */
  async createTicketIntention(
    data: { location_id: string }
  ): Promise<{
    status: boolean;
    clientToken?: string;
    message?: string;
  }> {
    try {
      const response = await this.client.post<TransactionIntentionResponse>(
        'elements/ticket/intention',
        data
      );

      if (response.data.data?.client_token) {
        return {
          status: true,
          clientToken: response.data.data.client_token,
        };
      }

      return {
        status: false,
        message: 'Failed to create ticket intention',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 2C. CREATE ACCOUNT VAULT (save card without charging)
   * POST /v1/accountvaults
   *
   * Saves a payment method for future use WITHOUT processing a transaction.
   * Used for trial subscriptions — the card is tokenized via a ticket_id from
   * Elements and stored as an account vault (saved source) on Fortis.
   */
  async createAccountVault(data: {
    ticket_id: string;
    location_id: string;
    payment_method: 'cc' | 'ach';
    account_holder_name?: string;
    accountvault_c1?: string;
    accountvault_c2?: string;
  }): Promise<{
    status: boolean;
    tokenId?: string;
    accountVaultId?: string;
    lastFour?: string;
    accountType?: string;
    message?: string;
  }> {
    try {
      console.log('[Fortis Account Vault] Creating:', { ...data, ticket_id: '***' });

      const response = await this.client.post('accountvaults', data);
      const vaultData = response.data.data;

      console.log('[Fortis Account Vault] Response:', {
        id: vaultData.id,
        payment_method: vaultData.payment_method,
        last_four: vaultData.last_four,
        active: vaultData.active,
      });

      return {
        status: true,
        tokenId: vaultData.id,
        accountVaultId: vaultData.id,
        lastFour: vaultData.last_four,
        accountType: vaultData.account_type,
      };
    } catch (error) {
      console.error('[Fortis Account Vault] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 2D. PROCESS TICKET SALE
   * POST /v1/transactions/cc/sale/ticket
   * 
   * Process a credit card payment using a ticket_id from Elements.
   * Can optionally save the card for future use with save_account: true
   */
  async processTicketSale(data: {
    ticket_id: string;
    transaction_amount: number;
    save_account?: boolean;
    location_id?: string;
    transaction_c1?: string;
    transaction_c2?: string;
  }): Promise<{
    status: boolean;
    transaction?: any;
    tokenId?: string;
    message?: string;
    reasonCode?: string;
  }> {
    try {
      console.log('[Fortis Ticket Sale] Processing:', data);
      
      const response = await this.client.post<TransactionResponse>(
        'transactions/cc/sale/ticket',
        data
      );

      const txData = response.data.data;
      
      console.log('[Fortis Ticket Sale] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        token_id: txData.token_id,
        transaction_amount: txData.transaction_amount,
      });

      // Check if transaction was approved
      const isApproved = txData.status_code === 101 && txData.reason_code_id === 1000;
      const isPending = txData.status_code === 102 && txData.reason_code_id === 1000;
      const hasTransactionId = !!txData.id;
      
      if (isApproved || isPending || (hasTransactionId && txData.reason_code_id === 1000)) {
        return {
          status: true,
          transaction: txData,
          tokenId: txData.token_id || undefined, // This is the saved card token
        };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';

      return {
        status: false,
        transaction: txData,
        message: `Payment declined: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      console.error('[Fortis Ticket Sale] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 2D. PROCESS ACH TICKET DEBIT
   * POST /v1/transactions/ach/debit/ticket
   *
   * Process an ACH/bank-account debit using a ticket_id from Fortis Elements.
   * Use save_account: true to tokenize the bank account for future charges.
   */
  async processACHTicketSale(data: {
    ticket_id: string;
    transaction_amount: number;
    save_account?: boolean;
    location_id?: string;
    transaction_c1?: string;
    transaction_c2?: string;
  }): Promise<{
    status: boolean;
    transaction?: any;
    tokenId?: string;
    message?: string;
    reasonCode?: string;
  }> {
    try {
      console.log('[Fortis ACH Ticket Debit] Processing:', data);

      const response = await this.client.post<TransactionResponse>(
        'transactions/ach/debit/ticket',
        data
      );

      const txData = response.data.data;

      console.log('[Fortis ACH Ticket Debit] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        token_id: txData.token_id,
        transaction_amount: txData.transaction_amount,
      });

      const hasTransactionId = !!txData.id;

      // ACH starts pending; final status comes via webhook. reason_code 1000 = accepted.
      if (txData.reason_code_id === 1000 || (hasTransactionId && !txData.reason_code_id)) {
        return {
          status: true,
          transaction: txData,
          tokenId: txData.token_id || undefined,
          message: 'ACH transaction initiated - waiting for bank clearance',
        };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';

      return {
        status: false,
        transaction: txData,
        message: `ACH transaction failed: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      console.error('[Fortis ACH Ticket Debit] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 3. CREDIT CARD SALE WITH TOKEN
   * POST /v1/transactions/cc/sale/token
   * 
   * Process a credit card payment using saved token
   */
  async processCreditCardSale(data: CreditCardSaleData): Promise<{
    status: boolean;
    transaction?: TransactionResponse['data'];
    message?: string;
    reasonCode?: string;
    /** HTTP status when Fortis refused the request (e.g. 412 validation); no transaction was created. */
    httpStatus?: number;
  }> {
    try {
      const response = await this.client.post<TransactionResponse>(
        'transactions/cc/sale/token',
        data
      );

      const txData = response.data.data;
      
      console.log('[Fortis CC Sale] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        transaction_amount: txData.transaction_amount,
        recurring_flag: txData.recurring_flag ?? null,
      });

      // Check if transaction was approved
      // status_code 101 = approved, 102 = pending
      // reason_code_id 1000 = approved
      const isApproved = txData.status_code === 101 && txData.reason_code_id === 1000;
      const isPending = txData.status_code === 102 && txData.reason_code_id === 1000;
      const hasTransactionId = !!txData.id;
      
      if (isApproved || isPending || (hasTransactionId && txData.reason_code_id === 1000)) {
        return {
          status: true,
          transaction: txData,
        };
      }

      // Transaction declined or failed
      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';

      return {
        status: false,
        transaction: txData,
        message: `Payment declined: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      const httpStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
      const message = this.formatError(error);
      // Status and message only: the raw axios error carries the request
      // headers, user-api-key included.
      console.error('[Fortis CC Sale] Error:', { httpStatus: httpStatus ?? null, message });
      return {
        status: false,
        message,
        httpStatus,
      };
    }
  }

  /**
   * 3B. CREDIT CARD AUTH ONLY WITH TOKEN
   * POST /v1/transactions/cc/auth-only/token
   *
   * Place an authorization hold on a saved card without settling the charge.
   * The merchant must call captureAuthorization (auth-complete) within their
   * authorization window (typically 7 days) to actually capture the funds,
   * or voidTransaction to release the hold.
   */
  async processCreditCardAuthOnly(data: CreditCardSaleData): Promise<{
    status: boolean;
    transaction?: TransactionResponse['data'];
    message?: string;
    reasonCode?: string;
  }> {
    try {
      const response = await this.client.post<TransactionResponse>(
        'transactions/cc/auth-only/token',
        data
      );

      const txData = response.data.data;

      console.log('[Fortis CC Auth-Only] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        transaction_amount: txData.transaction_amount,
      });

      // Auth-only is approved when reason_code_id is 1000.
      // Fortis returns status_code 102 (Sale, AuthOnly) for held authorizations.
      const hasTransactionId = !!txData.id;

      if (hasTransactionId && txData.reason_code_id === 1000) {
        return {
          status: true,
          transaction: txData,
        };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';
      return {
        status: false,
        transaction: txData,
        message: `Authorization declined: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      console.error('[Fortis CC Auth-Only] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 3C. CAPTURE AUTH (Auth Complete)
   * PATCH /v1/transactions/{id}/auth-complete
   *
   * Settle a previously authorized transaction. The capture amount can be less
   * than the original authorization (partial capture is allowed and is the
   * normal pattern for things like service industries).
   */
  async captureAuthorization(
    transactionId: string,
    amount: number // in cents
  ): Promise<{
    status: boolean;
    transaction?: TransactionResponse['data'];
    message?: string;
    reasonCode?: string;
  }> {
    try {
      const response = await this.client.patch<TransactionResponse>(
        `transactions/${transactionId}/auth-complete`,
        { transaction_amount: amount }
      );

      const txData = response.data.data;
      console.log('[Fortis Auth-Complete] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        transaction_amount: txData.transaction_amount,
      });

      if (txData.reason_code_id === 1000) {
        return { status: true, transaction: txData };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';
      return {
        status: false,
        transaction: txData,
        message: `Capture failed: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      console.error('[Fortis Auth-Complete] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 3D. VOID TRANSACTION
   * PATCH /v1/transactions/{id}/void
   *
   * Cancel a transaction before it has settled. Used to release an auth-only
   * hold or to cancel a sale that hasn't been batched out yet. After settlement
   * use refundTransaction instead.
   */
  async voidTransaction(transactionId: string): Promise<{
    status: boolean;
    transaction?: TransactionResponse['data'];
    message?: string;
  }> {
    try {
      const response = await this.client.patch<TransactionResponse>(
        `transactions/${transactionId}/void`,
        {}
      );

      const txData = response.data.data;
      console.log('[Fortis Void] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
      });

      if (txData.reason_code_id === 1000) {
        return { status: true, transaction: txData };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';
      return {
        status: false,
        transaction: txData,
        message: `Void failed: ${reasonMessage}`,
      };
    } catch (error) {
      console.error('[Fortis Void] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 4. ACH DEBIT WITH TOKEN
   * POST /v1/transactions/ach/debit/token
   * 
   * Process an ACH/bank account payment using saved token
   */
  async processACHDebit(data: ACHDebitData): Promise<{
    status: boolean;
    transaction?: TransactionResponse['data'];
    message?: string;
    reasonCode?: string;
  }> {
    try {
      const response = await this.client.post<TransactionResponse>(
        'transactions/ach/debit/token',
        data
      );

      const txData = response.data.data;
      
      console.log('[Fortis ACH Debit] Response:', {
        id: txData.id,
        status_code: txData.status_code,
        reason_code_id: txData.reason_code_id,
        transaction_amount: txData.transaction_amount,
      });

      // ACH transactions are accepted initially (reason_code 1000)
      // Final status comes via webhook after bank processing
      const hasTransactionId = !!txData.id;
      
      if (txData.reason_code_id === 1000 || (hasTransactionId && !txData.reason_code_id)) {
        return {
          status: true,
          transaction: txData,
          message: 'ACH transaction initiated - waiting for bank clearance',
        };
      }

      const reasonMessage = FORTIS_REASON_CODES[txData.reason_code_id?.toString()] || 'Unknown error';

      return {
        status: false,
        transaction: txData,
        message: `ACH transaction failed: ${reasonMessage}`,
        reasonCode: txData.reason_code_id?.toString(),
      };
    } catch (error) {
      console.error('[Fortis ACH Debit] Error:', error);
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 5. REFUND TRANSACTION
   * PATCH /v1/transactions/{transactionId}/refund
   * 
   * Refund a previously processed transaction
   */
  async refundTransaction(
    transactionId: string,
    amount: number // in cents
  ): Promise<{
    status: boolean;
    refund?: RefundResponse['data'];
    message?: string;
  }> {
    try {
      const response = await this.client.patch<RefundResponse>(
        `transactions/${transactionId}/refund`,
        { transaction_amount: amount }
      );

      return {
        status: true,
        refund: response.data.data,
        message: 'Refund processed successfully',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 6. GET LOCATIONS
   * GET /v1/locations
   * 
   * Fetches locations for the authenticated user
   * Used when location_id is not provided in onboarding webhook
   */
  async getLocations(): Promise<{
    status: boolean;
    locations?: Array<{
      id: string;
      name: string;
      product_transactions?: Array<{
        id: string;
        payment_method: string;
      }>;
    }>;
    message?: string;
  }> {
    try {
      const response = await this.client.get('locations');
      
      if (response.data?.list && Array.isArray(response.data.list)) {
        return {
          status: true,
          locations: response.data.list.map((loc: any) => ({
            id: loc.id,
            name: loc.name || loc.dba_name || 'Unknown',
            product_transactions: loc.product_transactions,
          })),
        };
      }
      
      return {
        status: false,
        message: 'No locations found',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 7. GET LOCATION DETAILS
   * GET /v1/locations/{locationId}
   * 
   * Fetches details for a specific location.
   * Pass expand: ['product_transactions'] to get the full PT records (otherwise
   * Fortis returns a [null] array for product_transactions).
   */
  async getLocation(
    locationId: string,
    options?: { expand?: string[]; timeout?: number }
  ): Promise<{
    status: boolean;
    location?: {
      id: string;
      name: string;
      product_transactions?: Array<{
        id: string;
        payment_method?: string;
        active?: number | boolean;
        title?: string;
        mcc?: string;
        sub_processor?: string;
      }>;
    };
    message?: string;
  }> {
    try {
      const params: Record<string, string> = {};
      if (options?.expand?.length) {
        params.expand = options.expand.join(',');
      }
      const response = await this.client.get(`locations/${locationId}`, {
        params,
        ...(options?.timeout ? { timeout: options.timeout } : {}),
      });
      
      if (response.data?.data) {
        const loc = response.data.data;
        return {
          status: true,
          location: {
            id: loc.id,
            name: loc.name || loc.dba_name || 'Unknown',
            product_transactions: loc.product_transactions,
          },
        };
      }
      
      return {
        status: false,
        message: 'Location not found',
      };
    } catch (error) {
      return {
        status: false,
        message: this.formatError(error),
      };
    }
  }

  /**
   * 8. LIST USERS
   * GET /v1/users
   *
   * The office-level onboarding user can read every user under its hierarchy,
   * including the `api.<LegalName>@<domain>` user Fortis provisions for a
   * merchant on approval. This is the only API-readable approval signal:
   * there is no onboarding-status endpoint (GET /v1/onboarding/{id} is
   * "Route not found") and /v1/locations is 403 for this user.
   *
   * `user_api_key` is masked in this response ("3...6"), so it cannot be used
   * to recover merchant credentials — those only ever arrive in the
   * onboarding webhook.
   */
  async listUsers(options?: { pageSize?: number; maxPages?: number }): Promise<{
    status: boolean;
    users?: FortisUserRecord[];
    message?: string;
  }> {
    const pageSize = options?.pageSize ?? 500;
    const maxPages = options?.maxPages ?? 20;
    const users: FortisUserRecord[] = [];

    try {
      for (let page = 1; page <= maxPages; page++) {
        const response = await this.client.get('users', {
          params: { 'page[size]': pageSize, 'page[number]': page },
          // Short per-call budget: this runs inside request handlers and a
          // 60s cron; a hung Fortis must not consume the whole function.
          timeout: 15000,
        });

        const list = response.data?.list;
        if (!Array.isArray(list)) {
          if (page === 1) return { status: false, message: 'No user list returned from Fortis' };
          break;
        }

        for (const u of list as Record<string, unknown>[]) {
          users.push({
            id: String(u.id),
            username: String(u.username || ''),
            email: String(u.email || ''),
            primaryLocationId: u.primary_location_id ? String(u.primary_location_id) : null,
            userTypeCode: typeof u.user_type_code === 'number' ? u.user_type_code : null,
            statusCode: typeof u.status_code === 'number' ? u.status_code : null,
            createdTs: typeof u.created_ts === 'number' ? u.created_ts : null,
          });
        }

        const pagination = response.data?.pagination as
          | { page_count?: number; total_count?: number }
          | undefined;
        const pageCount = typeof pagination?.page_count === 'number' ? pagination.page_count : null;
        if (list.length < pageSize) break;
        if (pageCount !== null && page >= pageCount) break;
        if (page === maxPages) {
          return {
            status: false,
            message: `Fortis users list exceeds ${maxPages * pageSize} users; refusing to reason on a partial list`,
          };
        }
      }

      return { status: true, users };
    } catch (error) {
      return { status: false, message: this.formatError(error) };
    }
  }

  /**
   * 9. ISSUE A NEW API KEY FOR A USER
   * POST /v1/users/{user_id}/api-key
   *
   * The office-level onboarding user may do this for any user under its
   * hierarchy, including the api.* user Fortis provisions for a merchant on
   * approval. This is the ONLY way to obtain a merchant's key in plain text
   * outside the onboarding webhook. It rotates the key: whatever key existed
   * before stops working the moment this returns, so the caller must persist
   * the result immediately.
   */
  async createUserApiKey(userId: string): Promise<{
    status: boolean;
    apiKey?: string;
    message?: string;
  }> {
    try {
      const response = await this.client.post(`users/${userId}/api-key`, {}, { timeout: 15000 });
      const key = response.data?.data?.user_api_key;
      if (typeof key === 'string' && key.trim()) {
        return { status: true, apiKey: key.trim() };
      }
      return { status: false, message: 'Fortis did not return a user_api_key' };
    } catch (error) {
      return { status: false, message: this.formatError(error) };
    }
  }

  /**
   * 10. GET A TRANSACTION
   * GET /v1/transactions/{transaction_id}
   *
   * Reads one transaction back with the merchant's own credentials. This is
   * the authoritative view of an ACH debit's progress — status_code 131
   * pending origination → 132 originating → 133 originated → 134 settled, or
   * 201 voided / 301 declined / 331 charged back, with the return reason in
   * reason_code_id (21xx = R01…) — see lib/fortis/ach-status.ts. Returns the
   * record verbatim; callers decide what to keep or log.
   */
  async getTransaction(
    transactionId: string,
    options?: { timeout?: number }
  ): Promise<{
    status: boolean;
    transaction?: Record<string, unknown>;
    httpStatus?: number;
    message?: string;
  }> {
    try {
      const response = await this.client.get(`transactions/${encodeURIComponent(transactionId)}`, {
        // Short per-call budget: this runs inside a bounded cron and a webhook
        // response; a hung Fortis must not consume either.
        timeout: options?.timeout ?? 15000,
      });
      const data = response.data?.data;
      if (data && typeof data === 'object') {
        return { status: true, transaction: data as Record<string, unknown> };
      }
      return { status: false, httpStatus: response.status, message: 'No transaction returned from Fortis' };
    } catch (error) {
      return {
        status: false,
        httpStatus: axios.isAxiosError(error) ? error.response?.status : undefined,
        message: this.formatError(error),
      };
    }
  }

  /**
   * Format error for user-friendly message
   */
  private formatError(error: unknown): string {
    if (axios.isAxiosError(error)) {
      const data = error.response?.data as any;
      
      if (data?.detail) {
        return data.detail;
      }
      
      if (data?.message) {
        return data.message;
      }

      if (error.message) {
        return error.message;
      }
    }

    if (error instanceof Error) {
      return error.message;
    }

    return 'An unknown error occurred';
  }

  /**
   * Get reason code message
   */
  static getReasonCodeMessage(reasonCode: number | string): string {
    return FORTIS_REASON_CODES[reasonCode.toString()] || 'Unknown reason code';
  }
}

/**
 * Factory function to create Fortis client
 * Uses environment variables matching original LunarPay config:
 * - fortis_environment: 'dev' or 'prd'
 * - fortis_developer_id_sandbox / fortis_developer_id_production
 * - fortis_onboarding_user_id_sandbox / fortis_onboarding_user_id_production
 * - fortis_onboarding_user_api_key_sandbox / fortis_onboarding_user_api_key_production
 */
export function createFortisClient(
  environment?: 'sandbox' | 'production',
  userId?: string,
  userApiKey?: string
): FortisClient {
  // Normalize environment - support both naming conventions and handle 'dev', 'development', 'test' as 'sandbox'
  const envRaw = environment || process.env.FORTIS_ENVIRONMENT || process.env.fortis_environment || 'sandbox';
  const env = (envRaw === 'production' || envRaw === 'prd' || envRaw === 'prod') 
    ? 'production' 
    : 'sandbox';
  
  // Get credentials from environment variables - support both naming conventions (FORTIS_* and fortis_*)
  // Priority: FORTIS_* (uppercase) first, then fortis_* (lowercase) as fallback
  const developerId = (env === 'sandbox'
    ? (process.env.FORTIS_DEVELOPER_ID_SANDBOX || process.env.fortis_developer_id_sandbox || '').trim()
    : (process.env.FORTIS_DEVELOPER_ID_PRODUCTION || process.env.fortis_developer_id_production || '').trim());
  
  const fortisUserId = userId?.trim() || (env === 'sandbox'
    ? (process.env.FORTIS_USER_ID_SANDBOX || process.env.fortis_onboarding_user_id_sandbox || '').trim()
    : (process.env.FORTIS_USER_ID_PRODUCTION || process.env.fortis_onboarding_user_id_production || '').trim());
  
  const fortisUserApiKey = userApiKey?.trim() || (env === 'sandbox'
    ? (process.env.FORTIS_USER_API_KEY_SANDBOX || process.env.fortis_onboarding_user_api_key_sandbox || '').trim()
    : (process.env.FORTIS_USER_API_KEY_PRODUCTION || process.env.fortis_onboarding_user_api_key_production || '').trim());

  // Debug logging in development
  if (process.env.NODE_ENV === 'development') {
    const maskCredential = (cred: string) => {
      if (!cred || cred.length <= 8) return '***';
      return `${cred.substring(0, 4)}...${cred.substring(cred.length - 4)}`;
    };
    console.log('[Fortis Client] Creating client with:', {
      environment: env,
      developerId: maskCredential(developerId),
      userId: maskCredential(fortisUserId),
      userApiKey: maskCredential(fortisUserApiKey),
      developerIdLength: developerId.length,
      userIdLength: fortisUserId.length,
      userApiKeyLength: fortisUserApiKey.length,
    });
  }

  // Validate all credentials are present
  if (!developerId || !fortisUserId || !fortisUserApiKey) {
    const missing = [];
    if (!developerId) missing.push(`FORTIS_DEVELOPER_ID_${env === 'sandbox' ? 'SANDBOX' : 'PRODUCTION'}`);
    if (!fortisUserId) missing.push(env === 'sandbox' ? 'FORTIS_USER_ID_SANDBOX' : 'FORTIS_USER_ID_PRODUCTION');
    if (!fortisUserApiKey) missing.push(env === 'sandbox' ? 'FORTIS_USER_API_KEY_SANDBOX' : 'FORTIS_USER_API_KEY_PRODUCTION');
    
    const errorMsg = `Fortis API credentials missing. Please set: ${missing.join(', ')}`;
    console.error('[Fortis Client]', errorMsg, {
      env,
      developerIdPresent: !!developerId,
      userIdPresent: !!fortisUserId,
      userApiKeyPresent: !!fortisUserApiKey,
    });
    throw new Error(errorMsg);
  }

  const config: FortisConfig = {
    environment: env,
    developerId,
    userId: fortisUserId,
    userApiKey: fortisUserApiKey,
  };

  return new FortisClient(config);
}

/**
 * Get Fortis location ID for transaction operations
 */
export function getFortisLocationId(): string {
  const fortisEnv = process.env.fortis_environment || 'dev';
  const env = fortisEnv === 'prd' ? 'production' : 'sandbox';
  
  return env === 'sandbox'
    ? (process.env.fortis_location_id_sandbox || process.env.FORTIS_LOCATION_ID_SANDBOX || '')
    : (process.env.fortis_location_id_production || process.env.FORTIS_LOCATION_ID_PRODUCTION || '');
}


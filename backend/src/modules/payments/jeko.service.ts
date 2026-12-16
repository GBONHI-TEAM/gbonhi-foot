import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Client du prestataire de paiement Jèko (Partner API).
 * Docs : https://developer.jeko.africa — Base URL unique (production,
 * pas de sandbox) : https://api.jeko.africa
 *
 * Tout est désactivé tant que JEKO_API_KEY / JEKO_API_KEY_ID / JEKO_STORE_ID
 * ne sont pas définis : `configured` renvoie false et aucune requête réseau
 * n'est tentée. On peut donc déployer l'architecture avant les clés.
 *
 * Flux « redirect » : le serveur crée une demande de paiement, reçoit une
 * `redirectUrl` (page hébergée Jèko), le client paie dans son application
 * Mobile Money, puis le résultat définitif arrive par webhook
 * (TRANSACTION_COMPLETED). Un paiement qui échoue n'envoie AUCUN webhook :
 * le statut se récupère via GET /partner_api/payment_requests/{id}.
 */
export interface JekoPaymentRequest {
  id: string;
  storeId: string;
  reference: string;
  type: string;
  paymentMethod: string;
  status: 'pending' | 'success' | 'error';
  redirectUrl: string | null;
  errorReason: string | null;
}

/** Corps du webhook TRANSACTION_COMPLETED (la transaction, sans enveloppe). */
export interface JekoTransactionWebhook {
  id: string;
  amount: { amount: number; currency: string };
  fees?: { amount: number; currency: string };
  status: 'pending' | 'success' | 'error';
  counterpartLabel?: string;
  counterpartIdentifier?: string;
  paymentMethod?: string;
  transactionType: 'payment' | 'transfer';
  storeId?: string;
  executedAt?: string;
  transactionDetails?: {
    id?: string;
    reference?: string;
    paymentLinkId?: string;
  };
}

@Injectable()
export class JekoService {
  private readonly logger = new Logger('JekoService');

  constructor(private readonly config: ConfigService) {}

  // ── Configuration (aucun secret n'est jamais renvoyé) ───────────────────────
  private get apiKey(): string {
    return (this.config.get<string>('JEKO_API_KEY') ?? '').trim();
  }
  private get apiKeyId(): string {
    return (this.config.get<string>('JEKO_API_KEY_ID') ?? '').trim();
  }
  private get storeId(): string {
    return (this.config.get<string>('JEKO_STORE_ID') ?? '').trim();
  }
  private get apiBase(): string {
    return (this.config.get<string>('JEKO_API_BASE') ?? 'https://api.jeko.africa').replace(/\/+$/, '');
  }
  private get webhookSecret(): string {
    return (this.config.get<string>('JEKO_WEBHOOK_SECRET') ?? '').trim();
  }
  get successUrl(): string {
    return (this.config.get<string>('JEKO_SUCCESS_URL') ?? '').trim();
  }
  get errorUrl(): string {
    return (this.config.get<string>('JEKO_ERROR_URL') ?? '').trim();
  }

  /** Vrai si la clé API, son ID et le magasin sont configurés. */
  get configured(): boolean {
    return this.apiKey.length > 0 && this.apiKeyId.length > 0 && this.storeId.length > 0;
  }

  /** État de la config (booléens, pour un endpoint de diagnostic admin). */
  diagnostics() {
    return {
      configured: this.configured,
      apiBase: this.apiBase,
      hasApiKeyId: this.apiKeyId.length > 0,
      hasStoreId: this.storeId.length > 0,
      hasWebhookSecret: this.webhookSecret.length > 0,
      successUrlSet: this.successUrl.length > 0,
      errorUrlSet: this.errorUrl.length > 0,
    };
  }

  // ── Création d'une demande de paiement (type redirect) ──────────────────────
  /**
   * Crée une demande de paiement Jèko et renvoie l'objet (dont `redirectUrl`).
   * `amount` est en FCFA entier ; l'API attend des centimes (multiple de 100).
   * `reference` : référence unique du paiement (5 à 100 caractères).
   */
  async createPaymentRequest(input: {
    amount: number;
    reference: string;
    paymentMethod: string;
    successUrl: string;
    errorUrl: string;
  }): Promise<JekoPaymentRequest> {
    if (!this.configured) {
      throw new ServiceUnavailableException('Le paiement Jèko n’est pas encore configuré.');
    }
    const body: Record<string, unknown> = {
      storeId: this.storeId,
      amountCents: Math.round(input.amount) * 100,
      currency: 'XOF',
      reference: input.reference,
      paymentDetails: {
        type: 'redirect',
        data: {
          paymentMethod: input.paymentMethod,
          successUrl: input.successUrl,
          errorUrl: input.errorUrl,
        },
      },
    };
    return this.request<JekoPaymentRequest>('POST', '/partner_api/payment_requests', body);
  }

  /** Récupère une demande de paiement par son id (statut courant). */
  async getPaymentRequest(id: string): Promise<JekoPaymentRequest> {
    return this.request<JekoPaymentRequest>('GET', `/partner_api/payment_requests/${encodeURIComponent(id)}`);
  }

  // ── Vérification de la signature du webhook ─────────────────────────────────
  /**
   * Vérifie l'en-tête `Jeko-Signature` : HMAC-SHA256 du CORPS BRUT, en
   * hexadécimal minuscule, sans préfixe ni horodatage (cf. doc webhooks).
   */
  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    const secret = this.webhookSecret;
    if (!secret || !signatureHeader) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    try {
      const sigBuf = Buffer.from(signatureHeader.trim(), 'hex');
      return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
    } catch {
      return false;
    }
  }

  // ── Appel HTTP interne ──────────────────────────────────────────────────────
  private async request<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<T> {
    const url = `${this.apiBase}${path}`;
    const rawBody = body ? JSON.stringify(body) : '';
    const headers: Record<string, string> = {
      'X-API-KEY': this.apiKey,
      'X-API-KEY-ID': this.apiKeyId,
    };
    if (body) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: body ? rawBody : undefined });
    } catch (e) {
      this.logger.error(`Appel Jèko échoué (${method} ${path}) : ${e instanceof Error ? e.message : e}`);
      throw new ServiceUnavailableException('Service de paiement Jèko indisponible. Réessaie dans un instant.');
    }

    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const err = data as { id?: string; code?: string; error?: string; message?: string } | null;
      const code = err?.code ?? err?.id ?? err?.error ?? `http-${res.status}`;
      this.logger.error(`Erreur Jèko (${method} ${path}) : ${res.status} ${code}${err?.message ? ` — ${err.message}` : ''}`);
      throw new ServiceUnavailableException(`Paiement Jèko refusé (${code}).`);
    }
    return data as T;
  }
}

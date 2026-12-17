import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Client du prestataire de paiement SasPay (dépannage pendant l'indisponibilité
 * des paiements en ligne Jèko — incident de sécurité, décembre 2026).
 * Docs : https://docs.saspay.me — Base URL live : https://api.saspay.me/api/v1
 * (sandbox : https://sandbox-api.saspay.me/api/v1 — ATTENTION : une clé
 * sk_test_ utilisée sur l'hôte live débite de l'argent réel, l'URL décide de
 * l'environnement, pas le préfixe de la clé).
 *
 * Tout est désactivé tant que SASPAY_API_KEY n'est pas défini : `configured`
 * renvoie false et aucune requête réseau n'est tentée.
 *
 * Flux « checkout hébergé » : le serveur crée une session
 * (POST /checkout-sessions/), reçoit une `checkout_url` (page pay.saspay.me),
 * le client choisit son opérateur (Wave, Orange, MTN, Moov) et paie, puis le
 * résultat arrive par webhook (transaction.success / .failed / .cancelled)
 * et/ou par sondage GET /checkout-sessions/{id}/status/.
 * Montant minimum : 200 FCFA.
 */
export interface SasPayCheckoutSession {
  id: string;
  checkout_url: string;
  status: string; // PENDING | PAID | ...
  amount?: string;
  currency?: string;
  metadata?: Record<string, unknown>;
}

export interface SasPayCheckoutStatus {
  id: string;
  status: string; // PENDING | PAID | FAILED | CANCELLED | EXPIRED | ...
  transaction_id?: string | null;
  transaction_status?: string | null; // SUCCESS | FAILED | ...
  transaction_reference?: string | null;
}

/** Enveloppe du webhook SasPay : { event, data }. */
export interface SasPayWebhookEvent {
  event: string;
  data?: {
    id?: string;
    reference?: string;
    type?: string;
    status?: string;
    amount?: string;
    fee?: string;
    charged?: string;
    net_amount?: string;
    fee_charge_mode?: string;
    currency?: string;
    country?: string;
    network?: string;
    msisdn?: string;
    metadata?: Record<string, unknown>;
  };
}

@Injectable()
export class SasPayService {
  private readonly logger = new Logger('SasPayService');

  constructor(private readonly config: ConfigService) {}

  // ── Configuration (aucun secret n'est jamais renvoyé) ───────────────────────
  private get apiKey(): string {
    return (this.config.get<string>('SASPAY_API_KEY') ?? '').trim();
  }
  private get apiBase(): string {
    return (this.config.get<string>('SASPAY_API_BASE') ?? 'https://api.saspay.me/api/v1').replace(/\/+$/, '');
  }
  private get webhookSecret(): string {
    return (this.config.get<string>('SASPAY_WEBHOOK_SECRET') ?? '').trim();
  }
  get returnUrl(): string {
    return (this.config.get<string>('SASPAY_RETURN_URL') ?? '').trim();
  }

  /** Vrai si le secret de signature du webhook est configuré. */
  get hasWebhookSecret(): boolean {
    return this.webhookSecret.length > 0;
  }

  /** Vrai si la clé API est configurée. */
  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  /** État de la config (booléens, pour un endpoint de diagnostic admin). */
  diagnostics() {
    return {
      configured: this.configured,
      apiBase: this.apiBase,
      hasWebhookSecret: this.webhookSecret.length > 0,
      returnUrlSet: this.returnUrl.length > 0,
    };
  }

  // ── Création d'une session de checkout hébergé ──────────────────────────────
  /**
   * Crée une session de checkout SasPay et renvoie l'objet (dont
   * `checkout_url`). `amount` est en FCFA entier ; l'API attend une chaîne
   * décimale. `fee_charge_mode: 'DEDUCTED'` = le client paie exactement le
   * montant demandé, les frais sont déduits du net reversé (pris en compte
   * seulement si l'option ALLOW_CLIENT_OVERRIDE est activée sur le compte,
   * sinon le réglage par défaut du compte s'applique).
   */
  async createCheckoutSession(input: {
    amount: number;
    customerEmail: string;
    customerName: string;
    customerPhone?: string;
    description: string;
    returnUrl: string;
    metadata: Record<string, string>;
  }): Promise<SasPayCheckoutSession> {
    if (!this.configured) {
      throw new ServiceUnavailableException('Le paiement SasPay n’est pas encore configuré.');
    }
    const body: Record<string, unknown> = {
      amount: `${Math.round(input.amount)}.00`,
      currency: 'XOF',
      country: 'CI',
      customer_email: input.customerEmail,
      customer_name: input.customerName,
      description: input.description,
      return_url: input.returnUrl,
      fee_charge_mode: 'DEDUCTED',
      metadata: input.metadata,
    };
    if (input.customerPhone) body.customer_phone = input.customerPhone;
    return this.request<SasPayCheckoutSession>('POST', '/checkout-sessions/', body);
  }

  /** Statut courant d'une session de checkout (sondage de confirmation). */
  async getCheckoutSessionStatus(id: string): Promise<SasPayCheckoutStatus> {
    return this.request<SasPayCheckoutStatus>('GET', `/checkout-sessions/${encodeURIComponent(id)}/status/`);
  }

  // ── Vérification de la signature du webhook ─────────────────────────────────
  /**
   * Vérifie `X-Webhook-Signature` : HMAC-SHA256 hexadécimal minuscule de
   * « {X-Webhook-Timestamp}.{corps brut} », avec rejet si l'horodatage
   * s'écarte de plus de 5 minutes de notre horloge (anti-rejeu).
   */
  verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined, timestampHeader: string | undefined): boolean {
    const secret = this.webhookSecret;
    if (!secret || !signatureHeader || !timestampHeader) return false;
    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) return false;
    const expected = createHmac('sha256', secret).update(`${timestampHeader}.${rawBody}`).digest('hex');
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
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (body) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      this.logger.error(`Appel SasPay échoué (${method} ${path}) : ${e instanceof Error ? e.message : e}`);
      throw new ServiceUnavailableException('Service de paiement SasPay indisponible. Réessaie dans un instant.');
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
      this.logger.error(`Erreur SasPay (${method} ${path}) : ${res.status} ${code}${err?.message ? ` — ${err.message}` : ''}`);
      throw new ServiceUnavailableException(`Paiement SasPay refusé (${code}).`);
    }
    // L'API SasPay enveloppe ses réponses : { success, data: { ... } }.
    // On déballe `data` quand elle est présente (vérifié en production le
    // 17/12/2026 : sans déballage, checkout_url ressortait undefined et le
    // paiement basculait en simulé).
    const envelope = data as { success?: boolean; data?: unknown } | null;
    if (envelope && typeof envelope === 'object' && envelope.data && typeof envelope.data === 'object') {
      return envelope.data as T;
    }
    return data as T;
  }
}

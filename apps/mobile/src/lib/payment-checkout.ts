import { apiClient } from './api';
import { startJekoLeague, startJekoReservation, waitForJekoIntent } from './jeko-checkout';
import { startSasPayLeague, startSasPayReservation, waitForSasPayIntent } from './saspay-checkout';

/**
 * Point d'entrée unique du paiement Mobile Money.
 *
 * Le prestataire actif (SasPay ou Jèko) est décidé côté serveur par la
 * variable d'environnement PAYMENT_PROVIDER : basculer de l'un à l'autre ne
 * demande aucun nouveau build, juste un changement de variable dans Render.
 * En cas d'échec de lecture du prestataire, on retombe sur SasPay.
 */
export type PaymentStart = { checkout_url: string; intent_id: string };
export type PaymentFinalStatus = 'validated' | 'cancelled' | 'pending';

type Provider = 'saspay' | 'jeko';

let cachedProvider: Provider | null = null;

async function activeProvider(): Promise<Provider> {
  if (cachedProvider) return cachedProvider;
  try {
    const { data } = await apiClient.get<{ provider: string }>('/api/v1/payments/provider');
    cachedProvider = data.provider === 'jeko' ? 'jeko' : 'saspay';
  } catch {
    cachedProvider = 'saspay';
  }
  return cachedProvider;
}

/** Démarre un checkout pour une réservation. Ouvre le navigateur. */
export async function startReservationPayment(reservationId: string, paymentMethod: string): Promise<PaymentStart | null> {
  cachedProvider = null; // relire le prestataire à chaque paiement
  const provider = await activeProvider();
  return provider === 'jeko'
    ? startJekoReservation(reservationId, paymentMethod)
    : startSasPayReservation(reservationId, paymentMethod);
}

/** Démarre un checkout pour une inscription en ligue. Ouvre le navigateur. */
export async function startLeaguePayment(leagueId: string, teamId: string, paymentMethod: string): Promise<PaymentStart | null> {
  cachedProvider = null; // relire le prestataire à chaque paiement
  const provider = await activeProvider();
  return provider === 'jeko'
    ? startJekoLeague(leagueId, teamId, paymentMethod)
    : startSasPayLeague(leagueId, teamId, paymentMethod);
}

/** Sonde l'état de l'intent après retour du navigateur. */
export async function waitForPaymentIntent(intentId: string): Promise<PaymentFinalStatus> {
  const provider = await activeProvider();
  return provider === 'jeko' ? waitForJekoIntent(intentId) : waitForSasPayIntent(intentId);
}

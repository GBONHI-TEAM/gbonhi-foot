import * as WebBrowser from 'expo-web-browser';
import { apiClient } from './api';

/**
 * Parcours de paiement SasPay côté mobile (dépannage pendant l'indisponibilité
 * des paiements en ligne Jèko).
 *
 * SasPay fonctionne en checkout hébergé : le backend crée une session et
 * renvoie `checkout_url` (page pay.saspay.me) où le client choisit son
 * opérateur (Wave, Orange, MTN, Moov). On l'ouvre dans le NAVIGATEUR système
 * (via expo-web-browser), jamais en webview. Après retour, on sonde l'état de
 * l'intent jusqu'à confirmation (le backend re-vérifie la session SasPay).
 *
 * Tant que SasPay n'est pas configuré côté serveur, le backend répond 503 :
 * `start*` renvoie alors `null` pour permettre un repli vers le paiement
 * simulé existant.
 */
export type SasPayStart = { checkout_url: string; intent_id: string };
export type SasPayFinalStatus = 'validated' | 'cancelled' | 'pending';

function isNotConfigured(error: unknown): boolean {
  return (error as { response?: { status?: number } })?.response?.status === 503;
}

async function startCheckout(path: string, body: Record<string, unknown>): Promise<SasPayStart | null> {
  try {
    const { data } = await apiClient.post<SasPayStart>(path, body);
    await WebBrowser.openBrowserAsync(data.checkout_url);
    return data;
  } catch (error) {
    if (isNotConfigured(error)) throw new Error('Le paiement Mobile Money est momentanément indisponible. Réessaie dans quelques instants ou paie en espèces sur place.');
    throw error;
  }
}

/** Démarre un checkout SasPay pour une réservation. Ouvre le navigateur. */
export function startSasPayReservation(reservationId: string, paymentMethod: string): Promise<SasPayStart | null> {
  return startCheckout(`/api/v1/payments/saspay/reservations/${reservationId}/checkout`, { payment_method: paymentMethod });
}

/** Démarre un checkout SasPay pour une inscription en ligue. Ouvre le navigateur. */
export function startSasPayLeague(leagueId: string, teamId: string, paymentMethod: string): Promise<SasPayStart | null> {
  return startCheckout(`/api/v1/payments/saspay/leagues/${leagueId}/checkout`, { team_id: teamId, payment_method: paymentMethod });
}

/**
 * Sonde l'état de l'intent après retour du navigateur. Renvoie le statut final
 * ('validated' = payé & finalisé, 'cancelled' = échec) ou 'pending' si rien
 * n'est confirmé dans le délai imparti.
 */
export async function waitForSasPayIntent(
  intentId: string,
  { attempts = 20, intervalMs = 2000 }: { attempts?: number; intervalMs?: number } = {},
): Promise<SasPayFinalStatus> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const { data } = await apiClient.get<{ status: string }>(`/api/v1/payments/saspay/intents/${intentId}`);
      if (data.status === 'validated' || data.status === 'cancelled') {
        return data.status;
      }
    } catch {
      /* on réessaie */
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return 'pending';
}

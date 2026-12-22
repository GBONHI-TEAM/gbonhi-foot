import * as WebBrowser from 'expo-web-browser';
import { apiClient } from './api';

/**
 * Parcours de paiement Jèko côté mobile.
 *
 * Jèko fonctionne en checkout hébergé : le backend crée une demande de
 * paiement et renvoie `checkout_url` (page pay.jeko.africa). On l'ouvre dans
 * le NAVIGATEUR système (via expo-web-browser), jamais en webview — la page
 * rebondit ensuite vers l'application Mobile Money de l'utilisateur.
 * Après retour, on sonde l'état de l'intent jusqu'à confirmation (webhook
 * côté serveur, ou sondage Jèko par le backend si le webhook tarde).
 *
 * Tant que Jèko n'est pas configuré côté serveur, le backend répond 503 :
 * `start*` renvoie alors `null` pour permettre un repli vers le paiement
 * simulé existant.
 */
export type JekoStart = { checkout_url: string; intent_id: string };
export type JekoFinalStatus = 'validated' | 'cancelled' | 'pending';

function isNotConfigured(error: unknown): boolean {
  return (error as { response?: { status?: number } })?.response?.status === 503;
}

async function startCheckout(path: string, body: Record<string, unknown>): Promise<JekoStart | null> {
  try {
    const { data } = await apiClient.post<JekoStart>(path, body);
    // Ouvre la page Jèko dans le navigateur système (SFSafariViewController /
    // Chrome Custom Tab) — compatible avec le rebond vers l'app Mobile Money.
    await WebBrowser.openBrowserAsync(data.checkout_url);
    return data;
  } catch (error) {
    if (isNotConfigured(error)) throw new Error('Le paiement Mobile Money est momentanément indisponible. Réessaie dans quelques instants ou paie en espèces sur place.');
    throw error;
  }
}

/** Démarre un checkout Jèko pour une réservation. Ouvre le navigateur. */
export function startJekoReservation(reservationId: string, paymentMethod: string): Promise<JekoStart | null> {
  return startCheckout(`/api/v1/payments/jeko/reservations/${reservationId}/checkout`, { payment_method: paymentMethod });
}

/** Démarre un checkout Jèko pour une inscription en ligue. Ouvre le navigateur. */
export function startJekoLeague(leagueId: string, teamId: string, paymentMethod: string): Promise<JekoStart | null> {
  return startCheckout(`/api/v1/payments/jeko/leagues/${leagueId}/checkout`, { team_id: teamId, payment_method: paymentMethod });
}

/**
 * Sonde l'état de l'intent après retour du navigateur. Renvoie le statut final
 * ('validated' = payé & finalisé, 'cancelled' = échec) ou 'pending' si rien
 * n'est confirmé dans le délai imparti.
 */
export async function waitForJekoIntent(
  intentId: string,
  { attempts = 20, intervalMs = 2000 }: { attempts?: number; intervalMs?: number } = {},
): Promise<JekoFinalStatus> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const { data } = await apiClient.get<{ status: string }>(`/api/v1/payments/jeko/intents/${intentId}`);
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

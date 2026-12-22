import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { AppHeader } from '../../components/ui/app-header';
import { ScreenBackground } from '../../components/ui/screen-background';
import { apiClient } from '../../lib/api';
import { formatFcfa } from '../../types/terrain';
import { PendingReservationCart, useReservationCartStore } from '../../store/reservation-cart.store';
import { METHOD_META, formatDate, time, timeRemaining, isReservationExpired } from '../../lib/cart-format';
import { startReservationPayment, waitForPaymentIntent } from '../../lib/payment-checkout';

export default function CartPaymentScreen() {
  const router = useRouter();
  const { reservationId } = useLocalSearchParams<{ reservationId: string }>();
  const pendingReservations = useReservationCartStore((state) => state.pendingReservations);
  const removePendingReservation = useReservationCartStore((state) => state.removePendingReservation);

  const fromStore = useMemo(
    () => pendingReservations.find((r) => r.id === reservationId) ?? null,
    [pendingReservations, reservationId],
  );
  // Repli API : l'écran peut être ouvert hors panier (depuis le profil ou
  // l'accueil, via /reservation → « Valider »). Le store est alors vide, on
  // recharge la réservation en attente directement depuis le backend.
  const [fetched, setFetched] = useState<PendingReservationCart | null>(null);
  const [fetchDone, setFetchDone] = useState(false);
  useEffect(() => {
    if (fromStore) return;
    let mounted = true;
    (async () => {
      try {
        const { data } = await apiClient.get<{
          id: string; terrain_id?: string; reservation_date: string; start_hour: number; end_hour: number;
          duration_hours: number; total_price: number; created_at: string; status: string;
          terrain?: { id: string; name: string; city?: string | null; address?: string | null; photos?: string[] | null } | null;
        }>(`/api/v1/reservations/mine/${reservationId}`);
        if (!mounted) return;
        if (data.status === 'pending') {
          setFetched({
            id: data.id,
            terrain_id: data.terrain_id ?? data.terrain?.id ?? '',
            reservation_date: data.reservation_date,
            start_hour: data.start_hour,
            end_hour: data.end_hour,
            duration_hours: data.duration_hours,
            total_price: data.total_price,
            created_at: data.created_at,
            terrain: data.terrain ?? null,
          });
        }
      } catch {
        /* introuvable → géré par la redirection ci-dessous */
      } finally {
        if (mounted) setFetchDone(true);
      }
    })();
    return () => { mounted = false; };
  }, [fromStore, reservationId]);

  const reservation = fromStore ?? fetched;

  const [methods, setMethods] = useState<{ code: string; label: string }[]>([]);
  const [selectedMethod, setSelectedMethod] = useState('cash');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    (async () => {
      try {
        const { data } = await apiClient.get<{ code: string; label: string }[]>('/api/v1/payments/methods');
        const list = Array.isArray(data) ? data : [];
        if (list.length > 0) {
          setMethods(list);
          setSelectedMethod((c) => (list.some((m) => m.code === c) ? c : list[0].code));
        } else {
          setMethods([{ code: 'cash', label: 'Espèces' }]);
        }
      } catch {
        setMethods([{ code: 'cash', label: 'Espèces' }]);
      }
    })();
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const expired = reservation ? isReservationExpired(reservation.created_at, now) : false;

  const goBackToCart = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/cart');
  }, [router]);

  // Réservation absente (expirée / retirée / introuvable) → retour au panier.
  // On attend la fin du repli API avant de rediriger pour ne pas sortir de
  // l'écran pendant le chargement.
  useEffect(() => {
    if (!reservation && (fromStore !== null || fetchDone)) goBackToCart();
  }, [reservation, fromStore, fetchDone, goBackToCart]);

  async function removeAndLeave(context: 'cancel' | 'modify', afterRemove?: () => void) {
    if (!reservation || busy) return;
    try {
      setBusy(true);
      // 'cancel' = vraie annulation (visible dans « Annulées ») ; 'modify' = on
      // libère le créneau pour en rechoisir un (opération silencieuse).
      await apiClient.patch(`/api/v1/reservations/mine/${reservation.id}/cancel`, null, { params: { context } });
      removePendingReservation(reservation.id);
      (afterRemove ?? goBackToCart)();
    } catch (error: unknown) {
      const message = (error as { response?: { data?: { message?: string } } }).response?.data?.message ?? 'Action impossible. Réessaie.';
      Alert.alert('Action impossible', message);
    } finally {
      setBusy(false);
    }
  }

  function onModifier() {
    if (!reservation) return;
    Alert.alert('Modifier le créneau ?', 'Le créneau actuel sera libéré. Tu pourras en choisir un autre.', [
      { text: 'Retour', style: 'cancel' },
      { text: 'Modifier', onPress: () => { void removeAndLeave('modify', () => router.replace(`/terrain/${reservation.terrain_id}/creneau`)); } },
    ]);
  }

  function onAnnuler() {
    Alert.alert('Annuler la réservation ?', 'Le créneau sera libéré pour les autres joueurs.', [
      { text: 'Conserver', style: 'cancel' },
      { text: 'Annuler', style: 'destructive', onPress: () => { void removeAndLeave('cancel'); } },
    ]);
  }

  // T4 — Confirmation avant paiement : récapitulatif complet, le paiement
  // ne part qu'après « Confirmer ». « Annuler » ne paie rien.
  function onPay() {
    if (!reservation || busy || expired) return;
    const methodLabel = methods.find((m) => m.code === selectedMethod)?.label ?? selectedMethod;
    const durLabel = reservation.duration_hours % 1 === 0
      ? `${reservation.duration_hours} h`
      : `${reservation.duration_hours.toFixed(1).replace('.', ',')} h`;
    Alert.alert(
      'Confirmer le paiement ?',
      `${reservation.terrain?.name ?? 'Terrain'}\n${formatDate(reservation.reservation_date)} · ${time(reservation.start_hour)} – ${time(reservation.end_hour)} (${durLabel})\nPaiement : ${methodLabel}\nMontant total : ${formatFcfa(reservation.total_price)}`,
      [
        { text: 'Annuler', style: 'cancel' },
        { text: 'Confirmer', onPress: () => { void executePay(); } },
      ],
    );
  }

  async function executePay() {
    if (!reservation || busy || expired) return;
    try {
      setBusy(true);

      // Paiement Jèko (tous moyens Mobile Money) : checkout hébergé (ouvre le
      // navigateur) puis attente de la confirmation (webhook). Repli sur le
      // paiement simulé si Jèko n'est pas encore activé côté serveur.
      if (selectedMethod !== 'cash') {
        const started = await startReservationPayment(reservation.id, selectedMethod);
        if (started) {
          const status = await waitForPaymentIntent(started.intent_id);
          if (status === 'validated') {
            removePendingReservation(reservation.id);
            router.replace({
              pathname: '/terrain/[id]/confirmation',
              params: {
                id: reservation.terrain_id,
                reservationId: reservation.id,
                date: reservation.reservation_date,
                start: String(reservation.start_hour),
                total: String(reservation.total_price),
                method: selectedMethod,
              },
            });
          } else if (status === 'cancelled') {
            Alert.alert('Paiement non abouti', 'Le paiement n’a pas été finalisé. Aucun montant n’a été retenu.');
          } else {
            Alert.alert('Paiement en cours', 'Si tu as payé, la confirmation peut prendre un instant. Tu retrouveras ta réservation dans « Mes réservations ».');
          }
          return;
        }
        // started === null → Jèko non configuré → on continue vers le simulé.
      }

      const { data } = await apiClient.post<{ reservation_id: string; payment_method: string; cash: boolean }>(
        `/api/v1/payments/reservations/${reservation.id}/checkout`,
        { payment_method: selectedMethod },
      );
      removePendingReservation(reservation.id);
      router.replace({
        pathname: '/terrain/[id]/confirmation',
        params: {
          id: reservation.terrain_id,
          reservationId: data.reservation_id,
          date: reservation.reservation_date,
          start: String(reservation.start_hour),
          total: String(reservation.total_price),
          method: data.payment_method,
        },
      });
    } catch (error: unknown) {
      const message = (error as { response?: { data?: { message?: string } } }).response?.data?.message ?? (error instanceof Error ? error.message : 'Le paiement a échoué. Réessaie.');
      Alert.alert('Paiement impossible', message);
    } finally {
      setBusy(false);
    }
  }

  if (!reservation) {
    return (
      <ScreenBackground>
        <AppHeader title="Paiement" showLogo={false} centered onBack={goBackToCart} />
        <View className="flex-1 items-center justify-center"><ActivityIndicator color="#F7921E" /></View>
      </ScreenBackground>
    );
  }

  const dur = reservation.duration_hours % 1 === 0 ? reservation.duration_hours : reservation.duration_hours.toFixed(1).replace('.', ',');

  return (
    <ScreenBackground>
      <AppHeader title="Paiement" showLogo={false} centered onBack={goBackToCart} />
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 42, gap: 16 }}>
        {/* Récapitulatif compact de la réservation */}
        <View className="rounded-card p-4" style={{ backgroundColor: 'rgba(255,255,255,0.06)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)' }}>
          <Text className="text-white text-base font-black">{reservation.terrain?.name ?? 'Terrain'}</Text>
          <Text className="text-white/55 text-xs mt-0.5">📍 {reservation.terrain?.city ?? 'Abidjan'}</Text>
          <View className="h-px my-3" style={{ backgroundColor: 'rgba(255,255,255,0.1)' }} />
          <Row label="Date" value={formatDate(reservation.reservation_date)} />
          <Row label="Créneau" value={`${time(reservation.start_hour)} – ${time(reservation.end_hour)}`} />
          <Row label="Durée" value={`${dur} h`} />
          <View className="h-px my-2.5" style={{ backgroundColor: 'rgba(255,255,255,0.1)' }} />
          <Row label="Total" value={formatFcfa(reservation.total_price)} accent />
        </View>

        {/* Délai de validité */}
        <View className="rounded-btn p-3 flex-row items-center gap-3" style={{ backgroundColor: expired ? 'rgba(248,113,113,0.1)' : 'rgba(247,146,30,0.1)', borderWidth: 1, borderColor: expired ? 'rgba(248,113,113,0.55)' : 'rgba(247,146,30,0.5)' }}>
          <Text style={{ fontSize: 20 }}>{expired ? '⌛' : '⏱️'}</Text>
          <View className="flex-1">
            <Text className="text-white font-bold text-sm">{expired ? 'Créneau expiré' : `Créneau réservé : ${timeRemaining(reservation.created_at, now)}`}</Text>
            <Text className="text-white/60 text-xs mt-0.5">{expired ? 'Retour au panier…' : 'Paie avant la fin du délai.'}</Text>
          </View>
        </View>

        {/* Choix du moyen de paiement */}
        <View>
          <Text className="text-white font-bold text-base mb-2">Moyen de paiement</Text>
          {methods.map((m) => {
            const active = selectedMethod === m.code;
            const meta = METHOD_META[m.code] ?? {};
            return (
              <Pressable
                key={m.code}
                onPress={() => setSelectedMethod(m.code)}
                className="flex-row items-center gap-3 rounded-btn p-3 mb-2.5"
                style={{ borderWidth: 1.5, borderColor: active ? '#F7921E' : 'rgba(255,255,255,0.12)', backgroundColor: active ? 'rgba(247,146,30,0.08)' : 'rgba(255,255,255,0.04)' }}
              >
                <View style={{ width: 46, height: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', backgroundColor: 'rgba(255,255,255,0.08)' }}>
                  {meta.logo ? (
                    <Image source={meta.logo} style={{ width: 46, height: 46 }} resizeMode={meta.fit ?? 'cover'} />
                  ) : (
                    <Text style={{ fontSize: 22 }}>{meta.emoji ?? '💳'}</Text>
                  )}
                </View>
                <View className="flex-1">
                  <Text className="text-white font-bold text-base">{m.label}</Text>
                  {meta.subtitle ? <Text className="text-white/50 text-xs mt-0.5">{meta.subtitle}</Text> : null}
                </View>
                <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: active ? '#F7921E' : 'rgba(255,255,255,0.35)', alignItems: 'center', justifyContent: 'center' }}>
                  {active ? <View style={{ width: 11, height: 11, borderRadius: 6, backgroundColor: '#F7921E' }} /> : null}
                </View>
              </Pressable>
            );
          })}
        </View>

        {/* Payer (mis en valeur, en premier) puis Modifier + Annuler */}
        <Pressable onPress={onPay} disabled={busy || expired} className="h-14 rounded-btn items-center justify-center" style={{ backgroundColor: '#F7921E', opacity: expired ? 0.5 : 1 }}>
          {busy ? <ActivityIndicator color="#FFFFFF" /> : <Text className="text-white font-black text-base">Payer ma réservation</Text>}
        </Pressable>
        <View className="flex-row gap-2.5">
          <Pressable onPress={onModifier} disabled={busy || expired} className="flex-1 h-12 rounded-btn items-center justify-center" style={{ borderWidth: 1, borderColor: 'rgba(46,158,79,0.65)', opacity: busy || expired ? 0.5 : 1 }}>
            <Text style={{ color: '#4ADE80' }} className="font-bold text-sm">Modifier</Text>
          </Pressable>
          <Pressable onPress={onAnnuler} disabled={busy} className="flex-1 h-12 rounded-btn items-center justify-center" style={{ borderWidth: 1, borderColor: 'rgba(248,113,113,0.65)', opacity: busy ? 0.5 : 1 }}>
            <Text style={{ color: '#F87171' }} className="font-bold text-sm">Annuler</Text>
          </Pressable>
        </View>

        <Text className="text-white/45 text-center text-xs leading-5">
          {selectedMethod === 'cash'
            ? 'Paiement en espèces : la réservation est confirmée, à régler sur place au partenaire.'
            : 'Paiement Mobile Money sécurisé : tu seras redirigé vers la page de paiement pour valider.'}
        </Text>
      </ScrollView>
    </ScreenBackground>
  );
}

function Row({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <View className="flex-row items-center justify-between py-1.5 gap-4">
      <Text className="text-white/55 text-base">{label}</Text>
      <Text className="font-bold text-base text-right" style={{ color: accent ? '#F7921E' : '#FFFFFF' }}>{value}</Text>
    </View>
  );
}

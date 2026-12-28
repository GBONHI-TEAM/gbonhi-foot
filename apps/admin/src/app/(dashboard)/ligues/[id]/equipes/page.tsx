'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { Header } from '../../../../../components/layout/header';
import { useApiQuery } from '../../../../../lib/use-api-query';

interface RegistrationRow {
  id: string;
  team: { id: string; name: string; logo_url: string | null; primary_color: string | null };
  status: string;
  registrationAt: string;
  payment: {
    amount: number;
    currency: string;
    status: string;
    method: string | null;
    transactionId: string;
    provider: string | null;
    paidAt: string;
  } | null;
  registeredBy: string | null;
}

interface RegistrationsResponse {
  league: { id: string; name: string; max_teams: number };
  registrations: RegistrationRow[];
}

const METHOD_LABELS: Record<string, string> = {
  cash: 'Espèces',
  wave: 'Wave',
  orange: 'Orange Money',
  mtn: 'MTN MoMo',
  moov: 'Moov Money',
  mobile_money: 'Mobile Money',
  bank_transfer: 'Virement bancaire',
  card: 'Carte bancaire',
};

const PAYMENT_STATUS: Record<string, { label: string; bg: string; color: string }> = {
  accepted: { label: 'Accepté', bg: '#D1FAE5', color: '#15803D' },
  pending: { label: 'En attente', bg: '#FEF3C7', color: '#B45309' },
  refused: { label: 'Refusé', bg: '#FEE2E2', color: '#B91C1C' },
  cancelled: { label: 'Annulé', bg: '#FEE2E2', color: '#B91C1C' },
};

const fcfa = (n: number) => `${n.toLocaleString('fr-FR')} F`;
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

export default function EquipesInscritesPage() {
  const params = useParams<{ id: string }>();
  const q = useApiQuery<RegistrationsResponse>(
    ['league-registrations', params.id],
    `/leagues/${params.id}/registrations`,
  );
  const data = q.data && Array.isArray(q.data.registrations) ? q.data : null;
  const rows = data?.registrations ?? [];

  return (
    <>
      <Header title="Équipes inscrites" />
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/ligues" className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#1E7A3A]">
            <ArrowLeft size={15} /> Retour aux ligues
          </Link>
          <h2 className="mt-2 text-lg font-bold text-slate-900">
            {data ? data.league.name : 'Ligue'}
          </h2>
          <p className="text-sm text-slate-500">
            {rows.length}
            {data ? ` / ${data.league.max_teams}` : ''} équipe(s) inscrite(s)
          </p>
        </div>
      </div>

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="min-w-[980px] w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold text-slate-500">
              <tr>
                <th className="px-5 py-3">Équipe</th>
                <th className="px-4 py-3">Inscrite le</th>
                <th className="px-4 py-3">Inscrite par</th>
                <th className="px-4 py-3">Moyen</th>
                <th className="px-4 py-3">Montant</th>
                <th className="px-4 py-3">Statut paiement</th>
                <th className="px-4 py-3">Référence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {q.isLoading ? (
                <tr><td colSpan={7} className="px-5 py-9 text-center text-slate-400">Chargement…</td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={7} className="px-5 py-9 text-center text-slate-400">Aucune équipe inscrite à cette ligue pour le moment.</td></tr>
              ) : rows.map((r) => {
                const st = r.payment ? PAYMENT_STATUS[r.payment.status] : undefined;
                return (
                  <tr key={r.id} className="hover:bg-slate-50/70">
                    <td className="px-5 py-3">
                      <span className="flex items-center gap-2.5">
                        <span
                          className="flex h-8 w-8 items-center justify-center rounded-lg text-xs font-black text-white"
                          style={{ backgroundColor: r.team.primary_color?.trim() || '#1E7A3A' }}
                        >
                          {r.team.name.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
                        </span>
                        <span className="font-bold text-slate-900">{r.team.name}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{fmtDate(r.registrationAt)}</td>
                    <td className="px-4 py-3 text-slate-600">{r.registeredBy ?? '—'}</td>
                    <td className="px-4 py-3 text-slate-600">
                      {r.payment ? (METHOD_LABELS[r.payment.method ?? ''] ?? r.payment.method ?? '—') : '—'}
                      {r.payment?.provider ? <span className="text-slate-400"> · {r.payment.provider}</span> : null}
                    </td>
                    <td className="px-4 py-3 font-bold text-slate-900">{r.payment ? fcfa(r.payment.amount) : '—'}</td>
                    <td className="px-4 py-3">
                      {r.payment ? (
                        <span className="inline-flex rounded-full px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: st?.bg ?? '#E2E8F0', color: st?.color ?? '#475569' }}>
                          {st?.label ?? r.payment.status}
                        </span>
                      ) : (
                        <span className="text-slate-400">Aucun paiement</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-500">{r.payment?.transactionId ?? '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

'use client';

import { useMemo, useState } from 'react';
import { AlertTriangle, Download, Eye, FileDown, Search, Sheet, Wallet, X, Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Header } from '../../../../components/layout/header';
import { apiFetch } from '../../../../lib/api';
import { useApiQuery } from '../../../../lib/use-api-query';
import { createPdfBlob, createReceiptPdfBlob, createXlsxBlob, downloadBlob } from '../../../../lib/file-export';
import { useCurrentUser } from '../../../../lib/use-current-user';

interface PartnerRow { partnerId: string; partnerName: string; terrains: string[]; amountOwed: number; transactions: number; status: string; }
interface Settlement {
  id: string; partnerId: string; partnerName: string; amount: number; grossAmount: number; commission: number;
  transactions: number; method: string; reference: string | null; note: string | null;
  periodFrom: string | null; periodTo: string | null; createdAt: string;
  status: 'declared' | 'verified' | 'rejected'; operator: string | null;
  beneficiaryAccount: string | null; hasProof: boolean;
  createdBy: string | null; createdByName: string | null;
  verifiedBy: string | null; verifiedByName: string | null;
  verifiedAt: string | null; rejectedReason: string | null;
}

const fcfa = (value: number) => `${value.toLocaleString('fr-FR')} F`;
const METHOD_LABELS: Record<string, string> = { cash: 'Espèces', mobile_money: 'Mobile Money', bank_transfer: 'Virement bancaire', other: 'Autre' };
const OPERATOR_LABELS: Record<string, string> = { wave: 'Wave', orange: 'Orange Money', mtn: 'MTN MoMo', moov: 'Moov Money', bank_transfer: 'Virement bancaire' };
const SETTLEMENT_STATUS: Record<Settlement['status'], { label: string; bg: string; color: string }> = {
  declared: { label: 'Preuve jointe', bg: '#FEF3C7', color: '#B45309' },
  verified: { label: 'Vérifié', bg: '#D1FAE5', color: '#15803D' },
  rejected: { label: 'Rejeté', bg: '#FEE2E2', color: '#B91C1C' },
};
const PROOF_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const isLateDeclared = (s: Settlement) =>
  s.status === 'declared' && Date.now() - new Date(s.createdAt).getTime() > 3 * 24 * 60 * 60 * 1000;
const slug = (s: string) => s.toLocaleLowerCase('fr').replaceAll(/[^a-z0-9]+/g, '-');

function Badge({ status }: { status: string }) {
  const paid = status.toLocaleLowerCase('fr').includes('payé');
  return <span className="inline-flex rounded-full px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: paid ? '#D1FAE5' : '#FEF3C7', color: paid ? '#15803D' : '#B45309' }}>{status}</span>;
}

/** Génère et télécharge le reçu de reversement (PDF clair et explicite). */
function downloadReceipt(s: Settlement) {
  const lines: Array<[string, string]> = [];
  if (s.periodFrom || s.periodTo) lines.push(['Période couverte', `${s.periodFrom ?? '—'} au ${s.periodTo ?? '—'}`]);
  lines.push(
    ['Nombre de réservations soldées', String(s.transactions)],
    ['Montant total encaissé (brut)', fcfa(s.grossAmount)],
    ['Commission GBONHI (10%)', `- ${fcfa(s.commission)}`],
  );
  const payment: Array<[string, string]> = [
    ['Méthode de paiement', METHOD_LABELS[s.method] ?? s.method],
  ];
  if (s.operator) payment.push(['Opérateur', OPERATOR_LABELS[s.operator] ?? s.operator]);
  payment.push(['Réf. opérateur', s.reference || '—']);
  if (s.beneficiaryAccount) payment.push(['Bénéficiaire', s.beneficiaryAccount]);
  if (s.status === 'verified' && s.verifiedByName) {
    payment.push(['Vérifié par', `${s.verifiedByName}${s.verifiedAt ? ` le ${new Date(s.verifiedAt).toLocaleDateString('fr-FR')}` : ''}`]);
  }
  if (s.note) payment.push(['Note', s.note]);

  downloadBlob(
    createReceiptPdfBlob({
      docTitle: 'Reçu de reversement',
      reference: `N° ${s.id.slice(0, 8).toUpperCase()}`,
      dateLabel: new Date(s.createdAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }),
      statusLabel: s.status === 'verified' ? 'PAYÉ' : 'EN ATTENTE DE VÉRIFICATION',
      beneficiary: { name: s.partnerName, sub: 'Partenaire GBONHI FOOT' },
      lines,
      highlight: { label: 'MONTANT NET REVERSÉ AU PARTENAIRE', value: fcfa(s.amount) },
      payment,
      footerNote: s.status === 'verified'
        ? 'Ce reçu atteste du reversement ci-dessus au partenaire, preuve opérateur vérifiée. Statut : PAYÉ.'
        : 'Reversement déclaré avec preuve opérateur, en attente de vérification. Statut : EN ATTENTE DE VÉRIFICATION.',
    }),
    `recu-reversement-${slug(s.partnerName)}-${s.createdAt.slice(0, 10)}.pdf`,
  );
}

export default function PartenairesAPayerPage() {
  const router = useRouter();
  const partnersQ = useApiQuery<PartnerRow[]>(['finance-partners'], '/finance/partners');
  const settlementsQ = useApiQuery<Settlement[]>(['finance-settlements'], '/finance/settlements');
  const rows = Array.isArray(partnersQ.data) ? partnersQ.data : [];
  const settlements = Array.isArray(settlementsQ.data) ? settlementsQ.data : [];
  const loaded = !(partnersQ.isLoading || settlementsQ.isLoading);
  const load = () => { void partnersQ.refetch(); void settlementsQ.refetch(); };
  const { user } = useCurrentUser();
  const [statusFilter, setStatusFilter] = useState<'À payer' | 'À vérifier' | 'Reversements'>('À payer');
  const [actionError, setActionError] = useState('');
  const [search, setSearch] = useState('');
  const [settleTarget, setSettleTarget] = useState<PartnerRow | null>(null);

  const showingPaid = statusFilter !== 'À payer';
  const declared = settlements.filter((s) => s.status === 'declared');
  const lateDeclared = declared.filter(isLateDeclared);

  const filtered = useMemo(
    () => rows.filter((row) => `${row.partnerName} ${row.terrains.join(' ')}`.toLocaleLowerCase('fr').includes(search.toLocaleLowerCase('fr'))),
    [rows, search],
  );
  const filteredSettlements = useMemo(
    () => settlements
      .filter((s) => statusFilter !== 'À vérifier' || s.status === 'declared')
      .filter((s) => `${s.partnerName} ${s.reference ?? ''}`.toLocaleLowerCase('fr').includes(search.toLocaleLowerCase('fr'))),
    [settlements, search, statusFilter],
  );

  async function viewProof(s: Settlement) {
    setActionError('');
    try {
      const { url } = await apiFetch<{ url: string }>(`/finance/settlements/${s.id}/proof`);
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Preuve indisponible.');
    }
  }

  async function verify(s: Settlement) {
    setActionError('');
    try {
      await apiFetch(`/finance/settlements/${s.id}/verify`, { method: 'POST' });
      load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Vérification impossible.');
    }
  }

  async function reject(s: Settlement) {
    const reason = window.prompt('Motif du rejet (obligatoire) : preuve illisible, montant différent…');
    if (!reason?.trim()) return;
    setActionError('');
    try {
      await apiFetch(`/finance/settlements/${s.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Rejet impossible.');
    }
  }

  const canVerify = (s: Settlement) =>
    s.status === 'declared' &&
    (user?.role === 'SUPER_ADMIN' || user?.role === 'ADMIN') &&
    user?.id !== s.createdBy;

  const net = filtered.reduce((sum, row) => sum + row.amountOwed, 0);
  const gross = Math.round(net / 0.9);
  const commission = gross - net;
  const totalPaid = settlements.filter((s) => s.status === 'verified').reduce((sum, s) => sum + s.amount, 0);
  const exportRows = filtered.map((row) => [row.partnerName, row.terrains.join(', '), row.transactions, Math.round(row.amountOwed / 0.9), Math.round(row.amountOwed / 0.9) - row.amountOwed, row.amountOwed, row.status]);
  const fileName = `gbonhi-foot-partenaires-${new Date().toISOString().slice(0, 10)}`;

  return (
    <>
      <Header title="Partenaires à payer" />

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(['À payer', 'À vérifier', 'Reversements'] as const).map((status) => (
            <button key={status} onClick={() => setStatusFilter(status)} className="h-10 rounded-lg border px-4 text-sm font-semibold" style={{ backgroundColor: statusFilter === status ? '#F7921E' : 'white', borderColor: statusFilter === status ? '#F7921E' : '#E2E8F0', color: statusFilter === status ? '#1F2937' : '#64748B' }}>
              {status}{status === 'À vérifier' && declared.length > 0 ? ` (${declared.length})` : ''}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={() => router.push('/finance')} className="h-10 rounded-lg border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-600">Dashboard Finance</button>
          <button onClick={() => downloadBlob(createXlsxBlob('Partenaires à payer', [['Partenaire', 'Terrains', 'Réservations', 'Brut', 'Commission 10%', 'Net à reverser', 'Statut'], ...exportRows]), `${fileName}.xlsx`)} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-[#24883F] px-3 text-sm font-semibold text-[#24883F]"><Sheet size={15} /> XLSX</button>
          <button onClick={() => downloadBlob(createPdfBlob('Partenaires à payer', 'Période active', [['Total net à reverser', net], ['Commission GBONHI', commission], ['Dossiers', filtered.length]]), `${fileName}.pdf`)} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-[#24883F] px-3 text-sm font-semibold text-[#24883F]"><FileDown size={15} /> PDF</button>
        </div>
      </div>

      {lateDeclared.length > 0 && (
        <p className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
          <AlertTriangle size={16} /> {lateDeclared.length} reversement{lateDeclared.length > 1 ? 's' : ''} en attente de vérification depuis plus de 3 jours.
        </p>
      )}
      {actionError && <p className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-600">{actionError}</p>}

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <article className="rounded-2xl border-t-4 border-[#F7921E] bg-white p-4 shadow-sm"><p className="text-sm text-slate-500">Total à payer</p><p className="mt-1 text-2xl font-black text-[#F7921E]">{fcfa(net)}</p></article>
        <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><p className="text-sm text-slate-500">Déjà payé</p><p className="mt-1 text-2xl font-black text-[#24883F]">{fcfa(totalPaid)}</p></article>
        <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><p className="text-sm text-slate-500">À reverser</p><p className="mt-1 text-2xl font-black text-[#B45309]">{filtered.length} dossier{filtered.length > 1 ? 's' : ''}</p></article>
        <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><p className="text-sm text-slate-500">Commission GBONHI</p><p className="mt-1 text-2xl font-black text-[#24883F]">{fcfa(commission)}</p></article>
      </section>

      <section className="mt-5 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <h2 className="font-bold text-slate-900">{statusFilter === 'À vérifier' ? 'Reversements à vérifier' : showingPaid ? 'Historique des reversements' : 'Versements partenaires'}</h2>
          <label className="relative"><Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Rechercher…" className="h-9 w-56 rounded-lg border border-slate-200 pl-9 pr-3 text-sm outline-none focus:border-[#24883F]" /></label>
        </div>

        <div className="overflow-x-auto">
          {showingPaid ? (
            <table className="min-w-[1150px] w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-500"><tr><th className="px-5 py-3">Partenaire</th><th className="px-4 py-3">Date</th><th className="px-4 py-3">Statut</th><th className="px-4 py-3">Opérateur</th><th className="px-4 py-3">Référence</th><th className="px-4 py-3">Déclaré par</th><th className="px-4 py-3">Montant reversé</th><th className="px-4 py-3">Actions</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {!loaded ? (
                  <tr><td colSpan={8} className="px-5 py-9 text-center text-slate-400">Chargement…</td></tr>
                ) : filteredSettlements.length === 0 ? (
                  <tr><td colSpan={8} className="px-5 py-9 text-center text-slate-400">{statusFilter === 'À vérifier' ? 'Aucun reversement en attente de vérification.' : 'Aucun reversement enregistré.'}</td></tr>
                ) : filteredSettlements.map((s) => {
                  const meta = SETTLEMENT_STATUS[s.status];
                  const late = isLateDeclared(s);
                  return (
                    <tr key={s.id} className="hover:bg-slate-50/70" style={late ? { backgroundColor: '#FEF2F2' } : undefined}>
                      <td className="px-5 py-3 font-bold text-slate-900">{s.partnerName}{s.status === 'rejected' && s.rejectedReason ? <p className="mt-0.5 text-xs font-normal text-red-600">{s.rejectedReason}</p> : null}</td>
                      <td className="px-4 py-3 text-slate-600">{new Date(s.createdAt).toLocaleDateString('fr-FR')}{late ? <span className="ml-1 font-bold text-red-600">(&gt; 3 j)</span> : null}</td>
                      <td className="px-4 py-3"><span className="inline-flex rounded-full px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: meta.bg, color: meta.color }}>{meta.label}</span></td>
                      <td className="px-4 py-3 text-slate-600">{s.operator ? OPERATOR_LABELS[s.operator] ?? s.operator : METHOD_LABELS[s.method] ?? s.method}</td>
                      <td className="px-4 py-3 text-slate-600">{s.reference || '—'}</td>
                      <td className="px-4 py-3 text-slate-600">{s.createdByName ?? '—'}{s.verifiedByName ? <p className="text-xs text-slate-400">{s.status === 'rejected' ? 'Rejeté' : 'Vérifié'} par {s.verifiedByName}</p> : null}</td>
                      <td className="px-4 py-3 font-bold text-[#24883F]">{fcfa(s.amount)}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1.5">
                          {s.hasProof && <button onClick={() => void viewProof(s)} className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-600"><Eye size={13} /> Preuve</button>}
                          {canVerify(s) && <button onClick={() => void verify(s)} className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-bold text-white" style={{ backgroundColor: '#24883F' }}><Check size={13} /> Vérifier</button>}
                          {canVerify(s) && <button onClick={() => void reject(s)} className="inline-flex items-center gap-1 rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-bold text-red-600"><X size={13} /> Rejeter</button>}
                          {s.status !== 'rejected' && <button onClick={() => downloadReceipt(s)} className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-600"><Download size={13} /> Reçu</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <table className="min-w-[1100px] w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-500"><tr><th className="px-5 py-3">Partenaire / Terrain</th><th className="px-4 py-3">Réservations</th><th className="px-4 py-3">Montant brut</th><th className="px-4 py-3">Commission 10%</th><th className="px-4 py-3">Net à reverser</th><th className="px-4 py-3">Statut</th><th className="px-4 py-3">Action</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {!loaded ? (
                  <tr><td colSpan={7} className="px-5 py-9 text-center text-slate-400">Chargement…</td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={7} className="px-5 py-9 text-center text-slate-400">Aucun versement en attente.</td></tr>
                ) : filtered.map((row) => {
                  const rowGross = Math.round(row.amountOwed / 0.9);
                  const rowCommission = rowGross - row.amountOwed;
                  return (
                    <tr key={row.partnerId} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3"><p className="font-bold text-slate-900">{row.terrains[0] ?? 'Terrain partenaire'}</p><p className="mt-0.5 text-xs text-slate-400">{row.partnerName}{row.terrains.length > 1 ? ` · +${row.terrains.length - 1} terrain(s)` : ''}</p></td>
                      <td className="px-4 py-3 text-slate-700">{row.transactions}</td>
                      <td className="px-4 py-3 text-slate-700">{fcfa(rowGross)}</td>
                      <td className="px-4 py-3 font-semibold text-[#24883F]">{fcfa(rowCommission)}</td>
                      <td className="px-4 py-3 font-bold text-[#F7921E]">{fcfa(row.amountOwed)}</td>
                      <td className="px-4 py-3"><Badge status={row.status} /></td>
                      <td className="px-4 py-3">
                        <button onClick={() => setSettleTarget(row)} className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-bold text-white" style={{ backgroundColor: '#24883F' }}>
                          <Wallet size={13} /> Solder
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {filtered.length > 0 && (
                <tfoot><tr style={{ backgroundColor: '#0D1F0D' }} className="font-bold text-white"><td className="px-5 py-3">TOTAL</td><td className="px-4 py-3">{filtered.reduce((sum, row) => sum + row.transactions, 0)}</td><td className="px-4 py-3">{fcfa(gross)}</td><td className="px-4 py-3 text-emerald-300">{fcfa(commission)}</td><td className="px-4 py-3 text-[#FFB830]">{fcfa(net)}</td><td colSpan={2} /></tr></tfoot>
              )}
            </table>
          )}
        </div>
      </section>

      {settleTarget && (
        <SettleModal
          partner={settleTarget}
          onClose={() => setSettleTarget(null)}
          onDone={(receipt) => { setSettleTarget(null); void load(); if (receipt) downloadReceipt(receipt); }}
        />
      )}
    </>
  );
}

// ─── Modale de reversement ──────────────────────────────────────────────────

function SettleModal({ partner, onClose, onDone }: { partner: PartnerRow; onClose: () => void; onDone: (receipt: Settlement | null) => void; }) {
  const [operator, setOperator] = useState('wave');
  const [beneficiary, setBeneficiary] = useState('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [proof, setProof] = useState<File | null>(null);
  const [proofPreview, setProofPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const ready = !!proof && beneficiary.trim().length > 0 && reference.trim().length > 0;

  function pickProof(file: File | null) {
    setError('');
    if (proofPreview) URL.revokeObjectURL(proofPreview);
    setProofPreview(null);
    if (!file) { setProof(null); return; }
    if (!PROOF_TYPES.includes(file.type)) {
      setProof(null);
      setError('Format de preuve refusé : JPG, PNG, WebP ou PDF uniquement.');
      return;
    }
    if (file.size < 20 * 1024) {
      setProof(null);
      setError('Preuve trop petite (20 Ko minimum) : envoie une capture lisible du reçu opérateur.');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setProof(null);
      setError('Preuve trop volumineuse (10 Mo maximum).');
      return;
    }
    setProof(file);
    if (file.type.startsWith('image/')) setProofPreview(URL.createObjectURL(file));
  }

  async function confirm() {
    if (!proof || !ready) return;
    setBusy(true);
    setError('');
    try {
      const proofBase64 = await new Promise<string>((resolve, rejectPromise) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => rejectPromise(new Error('Lecture de la preuve impossible.'));
        reader.readAsDataURL(proof);
      });
      const receipt = await apiFetch<Settlement>(`/finance/partners/${partner.partnerId}/settle`, {
        method: 'POST',
        body: JSON.stringify({
          operator,
          beneficiary_account: beneficiary.trim(),
          reference: reference.trim(),
          proof_base64: proofBase64,
          proof_mime: proof.type,
          note: note.trim() || undefined,
        }),
      });
      onDone(receipt);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Reversement impossible.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-2xl bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100">
          <h3 className="font-bold text-slate-900">Déclarer le reversement</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700"><X size={18} /></button>
        </div>

        <div className="px-5 py-4">
          <div className="rounded-xl bg-slate-50 p-4 mb-4">
            <p className="text-sm text-slate-500">{partner.partnerName}</p>
            <p className="text-xs text-slate-400 mb-2">{partner.terrains.join(', ') || '—'} · {partner.transactions} réservation(s)</p>
            <p className="text-sm text-slate-500">Montant net à reverser</p>
            <p className="text-2xl font-black text-[#F7921E]">{fcfa(partner.amountOwed)}</p>
          </div>

          <label className="block text-xs font-semibold text-slate-600 mb-3">
            Opérateur
            <select value={operator} onChange={(e) => setOperator(e.target.value)} className="mt-1 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm">
              <option value="wave">Wave</option>
              <option value="orange">Orange Money</option>
              <option value="mtn">MTN MoMo</option>
              <option value="moov">Moov Money</option>
              <option value="bank_transfer">Virement bancaire</option>
            </select>
          </label>
          <label className="block text-xs font-semibold text-slate-600 mb-3">
            Numéro / compte bénéficiaire
            <input value={beneficiary} onChange={(e) => setBeneficiary(e.target.value)} className="mt-1 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm" placeholder="Ex. 07 07 07 07 07" />
          </label>
          <label className="block text-xs font-semibold text-slate-600 mb-3">
            Référence de transaction opérateur
            <input value={reference} onChange={(e) => setReference(e.target.value)} className="mt-1 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm" placeholder="N° affiché sur le reçu opérateur" />
          </label>
          <label className="block text-xs font-semibold text-slate-600 mb-3">
            Preuve du transfert (reçu opérateur — JPG, PNG, WebP ou PDF, 10 Mo max)
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf"
              onChange={(e) => pickProof(e.target.files?.[0] ?? null)}
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
            />
          </label>
          {proof && (
            <div className="mb-3 rounded-lg border border-slate-200 p-3">
              <p className="text-xs font-semibold text-slate-600">{proof.name} · {(proof.size / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 0 })} Ko</p>
              {proofPreview && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={proofPreview} alt="Aperçu de la preuve" className="mt-2 max-h-48 w-full rounded-md object-contain" />
              )}
            </div>
          )}
          <label className="block text-xs font-semibold text-slate-600">
            Note — optionnel
            <input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 h-10 w-full rounded-lg border border-slate-200 px-3 text-sm" />
          </label>

          {error && <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
          <p className="mt-3 text-[11px] text-slate-400">Espèces interdites : reversement par Mobile Money ou virement, preuve obligatoire. Le reversement part en « Preuve jointe » et ne portera « PAYÉ » qu’après vérification par un admin différent du déclarant.</p>
        </div>

        <div className="px-5 py-3 border-t border-slate-100 flex justify-end gap-2">
          <button onClick={onClose} disabled={busy} className="h-10 px-4 rounded-lg text-sm font-semibold text-slate-600 hover:bg-slate-50">Annuler</button>
          <button onClick={() => void confirm()} disabled={busy || !ready} className="h-10 px-4 rounded-lg text-sm font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-50" style={{ backgroundColor: '#24883F' }}>
            <Check size={15} /> {busy ? 'Envoi…' : 'Déclarer le reversement'}
          </button>
        </div>
      </div>
    </div>
  );
}

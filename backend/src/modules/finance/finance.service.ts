import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { SupabaseService } from '../auth/supabase.service';

const PROOF_BUCKET = 'finance-proofs';
const PROOF_MIN_BYTES = 20 * 1024;
const PROOF_MAX_BYTES = 10 * 1024 * 1024;

interface DecodedProof { buffer: Buffer; ext: string; mime: string; hash: string; }

/** Type réel du fichier par magic bytes : JPG, PNG, WebP ou PDF uniquement. */
function decodeProof(base64: string): DecodedProof {
  const clean = base64.replace(/^data:[^;]+;base64,/, '').trim();
  let buffer: Buffer;
  try {
    buffer = Buffer.from(clean, 'base64');
  } catch {
    throw new BadRequestException('Preuve illisible : encodage invalide.');
  }
  if (buffer.length < PROOF_MIN_BYTES) {
    throw new BadRequestException('Preuve trop petite (20 Ko minimum) : envoie une capture lisible du reçu opérateur.');
  }
  if (buffer.length > PROOF_MAX_BYTES) {
    throw new BadRequestException('Preuve trop volumineuse (10 Mo maximum).');
  }
  const isJpg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isWebp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  const isPdf = buffer.toString('ascii', 0, 4) === '%PDF';
  const kind = isJpg ? { ext: 'jpg', mime: 'image/jpeg' }
    : isPng ? { ext: 'png', mime: 'image/png' }
    : isWebp ? { ext: 'webp', mime: 'image/webp' }
    : isPdf ? { ext: 'pdf', mime: 'application/pdf' }
    : null;
  if (!kind) {
    throw new BadRequestException('Format de preuve refusé : JPG, PNG, WebP ou PDF uniquement.');
  }
  return { buffer, ...kind, hash: createHash('sha256').update(buffer).digest('hex') };
}

export interface CostRow {
  id: string;
  label: string;
  category: string;
  amount: number;
  incurred_on: string;
  created_at: string;
}

@Injectable()
export class FinanceService {
  private readonly logger = new Logger(FinanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
  ) {}

  /** Synthèse financière globale : CA, commission, reversé, coûts, marge nette. */
  async summary(from?: string, to?: string) {
    const period = this.period(from, to);
    const reservations = await this.prisma.reservation.findMany({
      where: { reservation_date: period, status: { in: ['confirmed', 'completed'] } },
      select: { total_price: true, platform_fee: true, partner_amount: true },
    });

    const ca = reservations.reduce((s, r) => s + (r.total_price ?? 0), 0);
    const commission = reservations.reduce((s, r) => s + (r.platform_fee ?? 0), 0);
    const reverse = reservations.reduce((s, r) => s + (r.partner_amount ?? 0), 0);
    const transactions = reservations.length;

    const costs = (await this.prisma.financeCost.aggregate({ where: { incurred_on: period }, _sum: { amount: true } }))._sum.amount ?? 0;

    return {
      ca,
      commission,
      reverse,
      transactions,
      costs,
      marge: commission - costs,
    };
  }

  /** Montants dus par partenaire (regroupés depuis les réservations). */
  async partners(from?: string, to?: string) {
    const period = this.period(from, to);
    const reservations = await this.prisma.reservation.findMany({
      // Uniquement les réservations NON encore soldées (settlement_id null) :
      // dès qu'un partenaire est reversé, ses réservations sortent du « à payer ».
      where: { reservation_date: period, status: { in: ['confirmed', 'completed'] }, settlement_id: null },
      select: {
        partner_amount: true,
        status: true,
        terrain: {
          select: { id: true, name: true, partner: { select: { id: true, full_name: true } } },
        },
      },
    });

    const map = new Map<
      string,
      { partnerId: string; partnerName: string; terrains: Set<string>; amountOwed: number; transactions: number }
    >();

    for (const r of reservations) {
      const p = r.terrain?.partner;
      if (!p) continue;
      const entry =
        map.get(p.id) ??
        { partnerId: p.id, partnerName: p.full_name ?? 'Partenaire', terrains: new Set<string>(), amountOwed: 0, transactions: 0 };
      entry.amountOwed += r.partner_amount ?? 0;
      entry.transactions += 1;
      if (r.terrain?.name) entry.terrains.add(r.terrain.name);
      map.set(p.id, entry);
    }

    return Array.from(map.values())
      .map((e) => ({
        partnerId: e.partnerId,
        partnerName: e.partnerName,
        terrains: Array.from(e.terrains),
        amountOwed: e.amountOwed,
        transactions: e.transactions,
        status: 'À payer',
      }))
      .sort((a, b) => b.amountOwed - a.amountOwed);
  }

  async listCosts(from?: string, to?: string): Promise<CostRow[]> {
    const period = this.period(from, to);
    const costs = await this.prisma.financeCost.findMany({
      where: { incurred_on: period },
      orderBy: [{ incurred_on: 'desc' }, { created_at: 'desc' }],
    });
    return costs.map((cost) => ({
      id: cost.id,
      label: cost.label,
      category: cost.category,
      amount: cost.amount,
      incurred_on: cost.incurred_on.toISOString().slice(0, 10),
      created_at: cost.created_at.toISOString(),
    }));
  }

  async createCost(input: { label: string; category?: string; amount: number; incurred_on?: string }, userId?: string) {
    const category = input.category?.trim() || 'AUTRE';
    const date = this.parseDate(input.incurred_on) ?? new Date();
    const cost = await this.prisma.financeCost.create({
      data: { label: input.label, category, amount: input.amount, incurred_on: date, created_by: userId },
    });
    return {
      id: cost.id,
      label: cost.label,
      category: cost.category,
      amount: cost.amount,
      incurred_on: cost.incurred_on.toISOString().slice(0, 10),
      created_at: cost.created_at.toISOString(),
    };
  }

  async deleteCost(id: string) {
    await this.prisma.financeCost.delete({ where: { id } });
    return { success: true };
  }

  /* ─── Reversements partenaires ───────────────────────────────────────────── */

  /**
   * Déclare un reversement AVEC preuve opérateur (28/12/2026) : crée le
   * reversement en statut 'declared', rattache les réservations, archive la
   * preuve dans le bucket privé. Le reçu ne porte « PAYÉ » qu'après
   * vérification par un SUPER_ADMIN/ADMIN différent du déclarant.
   * Espèces interdites : Mobile Money ou virement, preuve obligatoire.
   */
  async settlePartner(
    partnerId: string,
    dto: {
      from?: string; to?: string; operator: string; beneficiary_account: string;
      reference: string; proof_base64: string; proof_mime?: string; note?: string;
    },
    adminId?: string,
  ) {
    const operator = dto.operator.trim();
    const reference = dto.reference.trim();
    const beneficiary = dto.beneficiary_account.trim();
    if (!reference) throw new BadRequestException('La référence de transaction opérateur est obligatoire.');
    if (!beneficiary) throw new BadRequestException('Le numéro/compte bénéficiaire est obligatoire.');
    const proof = decodeProof(dto.proof_base64);

    // Anti-réutilisation : même preuve ou même transaction déjà déclarée.
    const duplicateProof = await this.prisma.partnerSettlement.findFirst({
      where: { proof_hash: proof.hash, status: { not: 'rejected' } },
      select: { id: true },
    });
    if (duplicateProof) {
      throw new BadRequestException(
        `Cette preuve a déjà été utilisée pour le reversement N° ${duplicateProof.id.slice(0, 8).toUpperCase()}.`,
      );
    }
    const duplicateRef = await this.prisma.partnerSettlement.findFirst({
      where: { operator, reference, status: { not: 'rejected' } },
      select: { id: true },
    });
    if (duplicateRef) {
      throw new BadRequestException('Cette référence de transaction opérateur a déjà été utilisée pour un reversement.');
    }

    const period = this.period(dto.from, dto.to);
    const reservations = await this.prisma.reservation.findMany({
      where: {
        settlement_id: null,
        status: { in: ['confirmed', 'completed'] },
        reservation_date: period,
        terrain: { partner_id: partnerId },
      },
      select: { id: true, partner_amount: true, total_price: true, platform_fee: true },
    });
    if (reservations.length === 0) {
      throw new BadRequestException('Aucun montant à reverser pour ce partenaire sur cette période.');
    }

    const amount = reservations.reduce((sum, r) => sum + (r.partner_amount ?? 0), 0);
    const gross = reservations.reduce((sum, r) => sum + (r.total_price ?? 0), 0);
    const commission = reservations.reduce((sum, r) => sum + (r.platform_fee ?? 0), 0);
    // Compat historique : method reste mobile_money / bank_transfer.
    const method = operator === 'bank_transfer' ? 'bank_transfer' : 'mobile_money';

    const settlement = await this.prisma.$transaction(async (tx) => {
      const created = await tx.partnerSettlement.create({
        data: {
          partner_id: partnerId,
          amount,
          gross_amount: gross,
          commission,
          transactions: reservations.length,
          method,
          operator,
          beneficiary_account: beneficiary,
          reference,
          note: dto.note?.trim() || null,
          period_from: this.parseDate(dto.from),
          period_to: this.parseDate(dto.to),
          created_by: adminId,
          status: 'declared',
          proof_hash: proof.hash,
        },
      });
      await tx.reservation.updateMany({
        where: { id: { in: reservations.map((r) => r.id) } },
        data: { settlement_id: created.id },
      });
      return created;
    });

    // Archivage de la preuve ; en cas d'échec, rollback complet pour ne pas
    // laisser un reversement déclaré sans preuve.
    const proofPath = `settlements/${settlement.id}/preuve.${proof.ext}`;
    const { error: uploadError } = await this.supabase.client.storage
      .from(PROOF_BUCKET)
      .upload(proofPath, proof.buffer, { contentType: proof.mime, upsert: false });
    if (uploadError) {
      this.logger.error(`Upload preuve reversement ${settlement.id} échoué : ${uploadError.message}`);
      await this.prisma.$transaction([
        this.prisma.reservation.updateMany({
          where: { settlement_id: settlement.id },
          data: { settlement_id: null },
        }),
        this.prisma.partnerSettlement.delete({ where: { id: settlement.id } }),
      ]);
      throw new BadRequestException(
        "La preuve n'a pas pu être archivée, le reversement n'a pas été déclaré. Réessaie dans quelques instants.",
      );
    }
    await this.prisma.partnerSettlement.update({
      where: { id: settlement.id },
      data: { proof_path: proofPath },
    });

    return this.getSettlement(settlement.id);
  }

  /** Vérification par un SUPER_ADMIN/ADMIN différent du déclarant. */
  async verifySettlement(id: string, userId: string) {
    const s = await this.prisma.partnerSettlement.findUnique({ where: { id } });
    if (!s) throw new BadRequestException('Reversement introuvable.');
    if (s.status !== 'declared') throw new BadRequestException('Ce reversement n’est pas en attente de vérification.');
    if (s.created_by && s.created_by === userId) {
      throw new ForbiddenException('Le déclarant ne peut pas vérifier son propre reversement.');
    }
    await this.prisma.partnerSettlement.update({
      where: { id },
      data: { status: 'verified', verified_by: userId, verified_at: new Date(), rejected_reason: null },
    });
    return this.getSettlement(id);
  }

  /** Rejet motivé : les réservations reviennent dans « à payer ». */
  async rejectSettlement(id: string, reason: string, userId: string) {
    const motif = reason.trim();
    if (!motif) throw new BadRequestException('Le motif de rejet est obligatoire.');
    const s = await this.prisma.partnerSettlement.findUnique({ where: { id } });
    if (!s) throw new BadRequestException('Reversement introuvable.');
    if (s.status !== 'declared') throw new BadRequestException('Ce reversement n’est pas en attente de vérification.');
    if (s.created_by && s.created_by === userId) {
      throw new ForbiddenException('Le déclarant ne peut pas rejeter son propre reversement.');
    }
    await this.prisma.$transaction([
      this.prisma.reservation.updateMany({
        where: { settlement_id: id },
        data: { settlement_id: null },
      }),
      this.prisma.partnerSettlement.update({
        where: { id },
        data: { status: 'rejected', rejected_reason: motif, verified_by: userId, verified_at: new Date() },
      }),
    ]);
    return this.getSettlement(id);
  }

  /** URL signée temporaire (5 min) de la preuve, bucket privé. */
  async getProofUrl(id: string) {
    const s = await this.prisma.partnerSettlement.findUnique({
      where: { id },
      select: { proof_path: true },
    });
    if (!s) throw new BadRequestException('Reversement introuvable.');
    if (!s.proof_path) throw new BadRequestException('Aucune preuve archivée pour ce reversement.');
    const { data, error } = await this.supabase.client.storage
      .from(PROOF_BUCKET)
      .createSignedUrl(s.proof_path, 300);
    if (error || !data?.signedUrl) {
      throw new BadRequestException('Impossible de générer le lien de la preuve. Réessaie dans quelques instants.');
    }
    return { url: data.signedUrl, expiresInSeconds: 300 };
  }

  /** Historique des reversements (onglet « Payé »). */
  async listSettlements(from?: string, to?: string) {
    const period = this.period(from, to);
    const rows = await this.prisma.partnerSettlement.findMany({
      where: Object.keys(period).length ? { created_at: period } : {},
      include: { partner: { select: { full_name: true } } },
      orderBy: { created_at: 'desc' },
    });
    const names = await this.profileNames(rows.flatMap((s) => [s.created_by, s.verified_by]));
    return rows.map((s) => this.serializeSettlement(s, names));
  }

  /** Détail d'un reversement (pour le reçu). */
  async getSettlement(id: string) {
    const s = await this.prisma.partnerSettlement.findUnique({
      where: { id },
      include: { partner: { select: { full_name: true } } },
    });
    if (!s) throw new BadRequestException('Reversement introuvable.');
    const names = await this.profileNames([s.created_by, s.verified_by]);
    return this.serializeSettlement(s, names);
  }

  private async profileNames(ids: Array<string | null>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (unique.length === 0) return new Map();
    const profiles = await this.prisma.profile.findMany({
      where: { id: { in: unique } },
      select: { id: true, full_name: true, username: true },
    });
    return new Map(profiles.map((p) => [p.id, p.full_name?.trim() || p.username?.trim() || '—']));
  }

  private serializeSettlement(
    s: {
      id: string; partner_id: string; amount: number; gross_amount: number; commission: number;
      transactions: number; method: string; reference: string | null; note: string | null;
      period_from: Date | null; period_to: Date | null; created_at: Date;
      status: string; operator: string | null; beneficiary_account: string | null;
      proof_path: string | null; created_by: string | null;
      verified_by: string | null; verified_at: Date | null; rejected_reason: string | null;
      partner?: { full_name: string | null } | null;
    },
    names: Map<string, string> = new Map(),
  ) {
    return {
      id: s.id,
      partnerId: s.partner_id,
      partnerName: s.partner?.full_name ?? 'Partenaire',
      amount: s.amount,
      grossAmount: s.gross_amount,
      commission: s.commission,
      transactions: s.transactions,
      method: s.method,
      reference: s.reference,
      note: s.note,
      periodFrom: s.period_from ? s.period_from.toISOString().slice(0, 10) : null,
      periodTo: s.period_to ? s.period_to.toISOString().slice(0, 10) : null,
      createdAt: s.created_at.toISOString(),
      status: s.status,
      operator: s.operator,
      beneficiaryAccount: s.beneficiary_account,
      hasProof: !!s.proof_path,
      createdBy: s.created_by,
      createdByName: s.created_by ? names.get(s.created_by) ?? null : null,
      verifiedBy: s.verified_by,
      verifiedByName: s.verified_by ? names.get(s.verified_by) ?? null : null,
      verifiedAt: s.verified_at ? s.verified_at.toISOString() : null,
      rejectedReason: s.rejected_reason,
    };
  }

  private period(from?: string, to?: string): { gte?: Date; lte?: Date } {
    const start = this.parseDate(from);
    const end = this.parseDate(to);
    if (from && !start) throw new BadRequestException('La date de début est invalide');
    if (to && !end) throw new BadRequestException('La date de fin est invalide');
    if (start && end && start > end) throw new BadRequestException('La période sélectionnée est invalide');
    if (end) end.setHours(23, 59, 59, 999);
    return { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };
  }

  private parseDate(value?: string): Date | null {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
}

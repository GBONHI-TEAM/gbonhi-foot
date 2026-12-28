import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateLeagueDto } from './dto/create-league.dto';
import { UpdateLeagueDto } from './dto/update-league.dto';
import { LeagueRewardDto } from './dto/league-reward.dto';
import { RegisterTeamDto } from './dto/register-team.dto';
import { ChangeStatusDto } from './dto/change-status.dto';
import { UserPayload } from '../../common/types/user-payload.type';
import { NotificationsService } from '../notifications/notifications.service';

const STATUS_TRANSITIONS: Record<string, string[]> = {
  BROUILLON: ['INSCRIPTIONS_OUVERTES'],
  INSCRIPTIONS_OUVERTES: ['INSCRIPTIONS_CLOSES', 'SUSPENDUE'],
  INSCRIPTIONS_CLOSES: ['INSCRIPTIONS_OUVERTES', 'EN_COURS', 'SUSPENDUE'],
  EN_COURS: ['SUSPENDUE', 'TERMINÉE'],
  SUSPENDUE: ['EN_COURS', 'ARCHIVÉE'],
  TERMINÉE: ['ARCHIVÉE'],
  ARCHIVÉE: [],
};

@Injectable()
export class LeaguesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Construit un résumé textuel des récompenses structurées, conservé dans la
   * colonne `rewards` (texte) pour rester lisible par le mobile qui affiche
   * encore `rewards` / `prize_info`. Ex: "1er : 100 000 FCFA" par ligne.
   */
  private rewardsToText(rewards?: LeagueRewardDto[] | null): string | null {
    if (!rewards || rewards.length === 0) return null;
    const fmt = new Intl.NumberFormat('fr-FR');
    const lines = rewards
      .filter((r) => r && r.label && r.label.trim().length > 0)
      .map((r) => {
        const label = r.label.trim();
        if (r.type === 'money' && typeof r.amount === 'number' && r.amount > 0) {
          return `${label} : ${fmt.format(r.amount)} FCFA`;
        }
        if (r.description && r.description.trim().length > 0) {
          return `${label} : ${r.description.trim()}`;
        }
        return label;
      });
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /**
   * Nettoie le tableau de récompenses : supprime les lignes vides (sans
   * intitulé) et normalise les montants (null hors type 'money').
   */
  private normalizeRewards(rewards?: LeagueRewardDto[] | null): LeagueRewardDto[] | null {
    if (!rewards) return null;
    const cleaned = rewards
      .filter((r) => r && typeof r.label === 'string' && r.label.trim().length > 0)
      .map((r) => ({
        label: r.label.trim(),
        type: r.type,
        amount: r.type === 'money' && typeof r.amount === 'number' ? r.amount : null,
        description: r.description?.trim() || null,
      }));
    return cleaned.length > 0 ? cleaned : null;
  }

  /** IDs des membres actifs des équipes données. */
  private async activeMemberIds(teamIds: string[]): Promise<string[]> {
    if (teamIds.length === 0) return [];
    const members = await this.prisma.teamMember.findMany({
      where: { team_id: { in: teamIds }, status: 'active' },
      select: { user_id: true },
    });
    return members.map((m) => m.user_id);
  }

  async create(dto: CreateLeagueDto, user: UserPayload) {
    const rewardsJson = this.normalizeRewards(dto.rewards_json);
    const rewardsText = rewardsJson ? this.rewardsToText(rewardsJson) : (dto.rewards ?? null);
    return this.prisma.tournament.create({
      data: {
        name: dto.name,
        description: dto.description,
        organizer_id: user.id,
        format: dto.format ?? 'round_robin',
        status: 'BROUILLON',
        max_teams: dto.max_teams,
        start_date: new Date(dto.start_date),
        end_date: new Date(dto.end_date),
        location: dto.location,
        banner_url: dto.banner_url,
        prize_info: dto.prize_info,
        level: dto.level,
        registration_fee: dto.registration_fee ?? 0,
        matches_per_team: dto.matches_per_team ?? null,
        legs: dto.legs ?? 1,
        pool_count: dto.pool_count ?? null,
        qualifiers_per_pool: dto.qualifiers_per_pool ?? null,
        match_duration_min: dto.match_duration_min ?? 60,
        round_interval_days: dto.round_interval_days ?? 7,
        rules: dto.rules ?? null,
        rewards: rewardsText,
        rewards_json: (rewardsJson ?? undefined) as any,
      },
    });
  }

  async findAll(query: { status?: string; search?: string }) {
    return this.prisma.tournament.findMany({
      where: {
        AND: [
          query.status ? { status: query.status } : {},
          query.search
            ? { name: { contains: query.search, mode: 'insensitive' } }
            : {},
        ],
      },
      include: {
        _count: { select: { teams: true, matches: true } },
        organizer: { select: { id: true, full_name: true } },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async findOne(id: string) {
    const league = await this.prisma.tournament.findUnique({
      where: { id },
      include: {
        teams: {
          include: {
            team: {
              include: {
                _count: { select: { members: true } },
                home_terrain: { select: { id: true, name: true, city: true } },
              },
            },
          },
        },
        matches: {
          include: { home_team: true, away_team: true },
          orderBy: [{ round: 'asc' }, { scheduled_at: 'asc' }],
        },
        _count: { select: { teams: true, matches: true } },
        organizer: { select: { id: true, full_name: true } },
      },
    });
    if (!league) throw new NotFoundException('Ligue introuvable');
    return league;
  }

  async update(id: string, dto: UpdateLeagueDto) {
    const league = await this.prisma.tournament.findUnique({ where: { id } });
    if (!league) throw new NotFoundException('Ligue introuvable');
    if (league.status === 'ARCHIVÉE') throw new BadRequestException('Une ligue archivée ne peut pas être modifiée');

    const { rewards_json, ...rest } = dto;
    // Si des récompenses structurées sont fournies, elles font autorité et on
    // régénère aussi le résumé texte (rewards) pour la compatibilité mobile.
    const rewardsPatch =
      rewards_json !== undefined
        ? (() => {
            const normalized = this.normalizeRewards(rewards_json);
            return {
              rewards_json: (normalized ?? null) as any,
              rewards: normalized ? this.rewardsToText(normalized) : null,
            };
          })()
        : {};

    return this.prisma.tournament.update({
      where: { id },
      data: {
        ...rest,
        ...rewardsPatch,
        start_date: dto.start_date ? new Date(dto.start_date) : undefined,
        end_date: dto.end_date ? new Date(dto.end_date) : undefined,
        updated_at: new Date(),
      },
    });
  }

  async changeStatus(id: string, dto: ChangeStatusDto) {
    const league = await this.prisma.tournament.findUnique({ where: { id } });
    if (!league) throw new NotFoundException('Ligue introuvable');

    const allowed = STATUS_TRANSITIONS[league.status] ?? [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(
        `Transition ${league.status} → ${dto.status} non autorisée`,
      );
    }

    if (dto.status === 'SUSPENDUE' && !dto.reason) {
      throw new BadRequestException('Une raison est requise pour suspendre une ligue');
    }

    const updated = await this.prisma.tournament.update({
      where: { id },
      data: { status: dto.status, updated_at: new Date() },
    });

    // Notifier les équipes inscrites lors des changements marquants.
    const notable: Record<string, { title: string; body: string }> = {
      INSCRIPTIONS_OUVERTES: { title: 'Inscriptions ouvertes', body: `Les inscriptions à ${league.name} sont ouvertes.` },
      EN_COURS: { title: 'La ligue démarre ⚽', body: `${league.name} a commencé. Bonne chance !` },
      TERMINÉE: { title: 'Ligue terminée', body: `${league.name} est terminée. Consulte le classement final.` },
    };
    const msg = notable[dto.status];
    if (msg) {
      const regs = await this.prisma.tournamentTeam.findMany({ where: { tournament_id: id }, select: { team_id: true } });
      const memberIds = await this.activeMemberIds(regs.map((r) => r.team_id));
      await this.notifications.notify(memberIds, {
        type: 'league_status',
        title: msg.title,
        body: msg.body,
        data: { league_id: id, status: dto.status },
      });
    }

    return updated;
  }

  async remove(id: string) {
    const league = await this.prisma.tournament.findUnique({ where: { id } });
    if (!league) throw new NotFoundException('Ligue introuvable');
    if (league.status !== 'BROUILLON') {
      throw new BadRequestException('Seule une ligue en brouillon peut être supprimée');
    }
    await this.prisma.tournament.delete({ where: { id } });
    return { message: 'Ligue supprimée' };
  }

  private isStaff(user: UserPayload) {
    return !['player', 'fan'].includes((user.role ?? '').toLowerCase());
  }

  /** L'inscription d'une équipe est réservée à son capitaine ou au staff. */
  private async assertRegistrationAuthority(teamId: string, user: UserPayload) {
    const team = await this.prisma.team.findUnique({
      where: { id: teamId },
      select: { id: true, name: true, home_terrain_id: true, coach_id: true },
    });
    if (!team) throw new NotFoundException('Équipe introuvable');
    if (this.isStaff(user) || team.coach_id === user.id) return team;
    const captain = await this.prisma.teamMember.findFirst({
      where: { team_id: teamId, user_id: user.id, role: 'captain', status: 'active' },
      select: { id: true },
    });
    if (!captain) throw new HttpException('Seul le capitaine peut inscrire son équipe.', HttpStatus.FORBIDDEN);
    return team;
  }

  /**
   * Etat de l'inscription pour le joueur connecté : utilisé par le mobile pour
   * ne jamais présenter un CTA "Inscrire" à une équipe déjà enregistrée.
   */
  async getMyRegistration(leagueId: string, user: UserPayload) {
    const league = await this.prisma.tournament.findUnique({
      where: { id: leagueId },
      select: { id: true, status: true, max_teams: true },
    });
    if (!league) throw new NotFoundException('Ligue introuvable');

    // Les équipes que le joueur est autorisé à inscrire (capitaine/créateur).
    // Elles ne suffisent pas à déterminer sa participation : un simple membre
    // doit également voir que SON équipe est déjà dans la ligue.
    const teams = await this.prisma.team.findMany({
      where: this.isStaff(user)
        ? {}
        : {
            OR: [
              { coach_id: user.id },
              { members: { some: { user_id: user.id, role: 'captain', status: 'active' } } },
            ],
          },
      select: { id: true, name: true, primary_color: true, logo_url: true, home_terrain_id: true },
      orderBy: { created_at: 'asc' },
    });
    const teamIds = teams.map((team) => team.id);
    const [registrations, playerParticipation, memberParticipation, totalRegistered] = await Promise.all([
      teamIds.length
        ? this.prisma.tournamentTeam.findMany({
          where: { tournament_id: leagueId, team_id: { in: teamIds } },
          include: {
            team: { select: { id: true, name: true, primary_color: true, logo_url: true } },
            league_payment: { select: { id: true, amount: true, status: true, transaction_id: true } },
          },
          orderBy: { registration_at: 'desc' },
        })
        : Promise.resolve([]),
      // Source de vérité persistante : ce verrou survit même si l'équipe est
      // modifiée après son inscription.
      this.isStaff(user)
        ? Promise.resolve(null)
        : this.prisma.leaguePlayerRegistration.findFirst({
            where: { tournament_id: leagueId, user_id: user.id },
            include: { team: { select: { id: true, name: true, primary_color: true, logo_url: true } } },
            orderBy: { created_at: 'desc' },
          }),
      // Compatibilité des inscriptions historiques, antérieures au verrou.
      this.isStaff(user)
        ? Promise.resolve(null)
        : this.prisma.tournamentTeam.findFirst({
            where: {
              tournament_id: leagueId,
              OR: [
                { team: { coach_id: user.id } },
                { team: { members: { some: { user_id: user.id, status: 'active' } } } },
              ],
            },
            include: { team: { select: { id: true, name: true, primary_color: true, logo_url: true } } },
            orderBy: { registration_at: 'desc' },
          }),
      this.prisma.tournamentTeam.count({ where: { tournament_id: leagueId } }),
    ]);
    const participation = playerParticipation ?? memberParticipation;

    // Équipe dont le joueur est simple membre (toutes fonctions confondues) :
    // permet au mobile d'expliquer qu'un non-capitaine ne peut pas inscrire son
    // équipe et doit demander à son capitaine, plutôt que d'afficher « Tu n'as
    // pas d'équipe ».
    const memberTeam = this.isStaff(user)
      ? null
      : await this.prisma.teamMember.findFirst({
          where: { user_id: user.id, status: 'active' },
          select: {
            role: true,
            team: { select: { id: true, name: true, primary_color: true, logo_url: true, coach_id: true } },
          },
          orderBy: { created_at: 'asc' },
        });
    const memberOf = memberTeam
      ? {
          team: {
            id: memberTeam.team.id,
            name: memberTeam.team.name,
            primary_color: memberTeam.team.primary_color,
            logo_url: memberTeam.team.logo_url,
          },
          is_captain: memberTeam.role === 'captain' || memberTeam.team.coach_id === user.id,
        }
      : null;

    return {
      teams,
      registrations,
      participation: participation
        ? { team: participation.team }
        : null,
      already_registered: registrations.length > 0 || participation !== null,
      registrations_open: league.status === 'INSCRIPTIONS_OUVERTES',
      league_full: totalRegistered >= league.max_teams,
      // true = le joueur peut inscrire une équipe (capitaine, créateur ou staff).
      can_register: this.isStaff(user) || teams.length > 0,
      // Équipe du joueur s'il en a une (même sans droit d'inscription).
      member_team: memberOf,
    };
  }

  /** Liste admin des équipes inscrites à une ligue, avec leur paiement. */
  async listRegistrations(leagueId: string) {
    const league = await this.prisma.tournament.findUnique({
      where: { id: leagueId },
      select: { id: true, name: true, max_teams: true },
    });
    if (!league) throw new NotFoundException('Ligue introuvable');
    const rows = await this.prisma.tournamentTeam.findMany({
      where: { tournament_id: leagueId },
      include: {
        team: { select: { id: true, name: true, logo_url: true, primary_color: true } },
        league_payment: {
          select: {
            amount: true, currency: true, status: true, payment_method: true,
            transaction_id: true, provider_data: true, created_at: true,
            user: { select: { full_name: true } },
          },
        },
      },
      orderBy: { registration_at: 'asc' },
    });
    return {
      league,
      registrations: rows.map((r) => {
        const pd = r.league_payment?.provider_data;
        const provider = pd && typeof pd === 'object' && !Array.isArray(pd) && typeof (pd as { provider?: unknown }).provider === 'string'
          ? ((pd as { provider: string }).provider)
          : null;
        return {
          id: r.id,
          team: r.team,
          status: r.status,
          registrationAt: r.registration_at.toISOString(),
          payment: r.league_payment
            ? {
                amount: r.league_payment.amount,
                currency: r.league_payment.currency,
                status: r.league_payment.status,
                method: r.league_payment.payment_method,
                transactionId: r.league_payment.transaction_id,
                provider,
                paidAt: r.league_payment.created_at.toISOString(),
              }
            : null,
          registeredBy: r.league_payment?.user?.full_name ?? null,
        };
      }),
    };
  }

  async registerTeam(leagueId: string, dto: RegisterTeamDto, user: UserPayload) {
    // Cette ancienne route est conservée pour compatibilité mais ne doit plus
    // créer d'inscription seule : le checkout crée paiement + inscription dans
    // une transaction atomique via POST /payments/leagues/:id/checkout.
    await this.assertRegistrationAuthority(dto.team_id, user);
    throw new HttpException(
      'Passe par le paiement de ligue pour confirmer l’inscription de ton équipe.',
      HttpStatus.PAYMENT_REQUIRED,
    );
  }

  async getStandings(
    leagueId: string,
    opts?: { period?: string; from?: string; to?: string },
  ) {
    const league = await this.prisma.tournament.findUnique({
      where: { id: leagueId },
      include: {
        teams: { include: { team: { select: { id: true, name: true, logo_url: true, primary_color: true } } } },
        matches: { where: { status: { in: ['TERMINÉ', 'VALIDÉ'] } } },
      },
    });
    if (!league) throw new NotFoundException('Ligue introuvable');

    // Date de référence d'un match joué (fin réelle, sinon horaire programmé).
    const matchDate = (m: { finished_at: Date | null; scheduled_at: Date | null }) =>
      m.finished_at ?? m.scheduled_at ?? new Date(0);

    const period = (opts?.period ?? 'season').toLowerCase();
    const parseDay = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00.000Z`) : null);

    // Fenêtre temporelle (mois en cours / période personnalisée). `last5` est géré
    // par équipe plus bas (5 derniers matchs de CHAQUE équipe).
    let start: Date | null = null;
    let end: Date | null = null;
    if (period === 'month') {
      const now = new Date();
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      end = now;
    } else if (period === 'custom' || period === 'period') {
      start = parseDay(opts?.from);
      end = parseDay(opts?.to);
      if (end) end.setUTCHours(23, 59, 59, 999);
    }

    const inWindow = (m: { finished_at: Date | null; scheduled_at: Date | null }) => {
      if (!start && !end) return true;
      const d = matchDate(m).getTime();
      if (start && d < start.getTime()) return false;
      if (end && d > end.getTime()) return false;
      return true;
    };

    const standings = league.teams.map(({ team }) => {
      let teamMatches = league.matches.filter(
        (m) => (m.home_team_id === team.id || m.away_team_id === team.id) && inWindow(m),
      );

      // « 5 derniers matchs » : on ne garde que les 5 rencontres les plus
      // récentes de cette équipe (forme récente).
      if (period === 'last5') {
        teamMatches = [...teamMatches]
          .sort((a, b) => matchDate(b).getTime() - matchDate(a).getTime())
          .slice(0, 5);
      }

      let played = 0, won = 0, drawn = 0, lost = 0, gf = 0, ga = 0;

      for (const match of teamMatches) {
        const isHome = match.home_team_id === team.id;
        const teamScore = isHome ? match.home_score : match.away_score;
        const oppScore = isHome ? match.away_score : match.home_score;

        played++;
        gf += teamScore;
        ga += oppScore;
        if (teamScore > oppScore) won++;
        else if (teamScore === oppScore) drawn++;
        else lost++;
      }

      return {
        team,
        played,
        won,
        drawn,
        lost,
        goals_for: gf,
        goals_against: ga,
        goal_diff: gf - ga,
        points: won * 3 + drawn,
      };
    });

    standings.sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points;
      if (b.goal_diff !== a.goal_diff) return b.goal_diff - a.goal_diff;
      return b.goals_for - a.goals_for;
    });

    return standings.map((s, i) => ({ rank: i + 1, ...s }));
  }
}

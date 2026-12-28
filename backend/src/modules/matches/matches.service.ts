import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateMatchDto } from './dto/create-match.dto';
import { UpdateMatchDto } from './dto/update-match.dto';
import { ChangeMatchStatusDto } from './dto/change-status.dto';
import { CreateEventDto } from './dto/create-event.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { BracketService } from '../calendar/bracket.service';
import { UserPayload } from '../../common/types/user-payload.type';
import { ForbiddenException } from '@nestjs/common';

interface LineupPlayerInput {
  name?: string;
  role?: string;
  number?: number | null;
  position?: string | null;
  user_id?: string | null;
}

const MATCH_INCLUDE = {
  home_team: { select: { id: true, name: true, logo_url: true, primary_color: true } },
  away_team: { select: { id: true, name: true, logo_url: true, primary_color: true } },
  tournament: { select: { id: true, name: true } },
  referee: { select: { id: true, full_name: true } },
} as const;

@Injectable()
export class MatchesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly bracket: BracketService,
  ) {}

  /**
   * Notifications de match (L7, retour testeur 23/11) : 1 h avant le coup
   * d'envoi + au coup d'envoi, aux joueurs actifs des deux équipes.
   * Déclenché par un cron externe (même mécanisme que les rappels de
   * réservation : Render gratuit s'endort, pas de @Cron interne).
   * Idempotent : dédoublonnage via l'existence d'une notification du même
   * type portant le match_id, donc appelable aussi souvent que voulu.
   */
  async sendMatchReminders() {
    const now = new Date();
    const in65Min = new Date(now.getTime() + 65 * 60_000);
    const ago25Min = new Date(now.getTime() - 25 * 60_000);

    // Fenêtres : « 1 h avant » = match qui commence dans les 65 prochaines
    // minutes ; « coup d'envoi » = match commencé depuis moins de 25 minutes.
    const matches = await this.prisma.match.findMany({
      where: {
        scheduled_at: { gte: ago25Min, lte: in65Min },
        status: { notIn: ['TERMINÉ', 'finished', 'completed', 'ANNULÉ', 'cancelled'] },
      },
      select: {
        id: true,
        scheduled_at: true,
        tournament_id: true,
        home_team_id: true,
        away_team_id: true,
        home_team: { select: { name: true } },
        away_team: { select: { name: true } },
      },
    });
    if (matches.length === 0) return { sent: 0 };

    const recent = await this.prisma.notification.findMany({
      where: {
        type: { in: ['match_reminder_1h', 'match_kickoff'] },
        created_at: { gte: new Date(now.getTime() - 2 * 86_400_000) },
      },
      select: { type: true, data: true },
    });
    const alreadySent = new Set(
      recent
        .map((n) => {
          const mid = (n.data as { match_id?: string } | null)?.match_id;
          return mid ? `${n.type}:${mid}` : null;
        })
        .filter((k): k is string => !!k),
    );

    let sent = 0;
    for (const m of matches) {
      if (!m.scheduled_at) continue;
      const startsAt = new Date(m.scheduled_at);
      const isKickoff = startsAt <= now;
      const type = isKickoff ? 'match_kickoff' : 'match_reminder_1h';
      if (alreadySent.has(`${type}:${m.id}`)) continue;

      const memberIds = await this.matchMemberIds(m.home_team_id, m.away_team_id);
      if (memberIds.length === 0) continue;

      const home = m.home_team?.name ?? 'Domicile';
      const away = m.away_team?.name ?? 'Extérieur';
      const hhmm = startsAt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      await this.notifications.notify(memberIds, {
        type,
        title: isKickoff ? 'Coup d’envoi ! ⚽' : 'Match dans 1 heure ⚽',
        body: isKickoff
          ? `${home} vs ${away} : le match vient de commencer. Bon match !`
          : `${home} vs ${away} commence à ${hhmm}. Prépare-toi !`,
        data: { match_id: m.id, tournament_id: m.tournament_id },
      });
      sent += 1;
    }
    return { sent };
  }

  /** IDs des membres actifs des deux équipes d'un match. */
  private async matchMemberIds(homeTeamId?: string | null, awayTeamId?: string | null): Promise<string[]> {
    const ids = [homeTeamId, awayTeamId].filter((v): v is string => !!v);
    if (ids.length === 0) return [];
    const members = await this.prisma.teamMember.findMany({
      where: { team_id: { in: ids }, status: 'active' },
      select: { user_id: true },
    });
    return members.map((m) => m.user_id);
  }

  findAll(query: { tournament_id?: string; status?: string; date?: string }) {
    return this.prisma.match.findMany({
      where: {
        ...(query.tournament_id ? { tournament_id: query.tournament_id } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.date
          ? {
              scheduled_at: {
                gte: new Date(`${query.date}T00:00:00`),
                lt: new Date(`${query.date}T23:59:59`),
              },
            }
          : {}),
      },
      include: MATCH_INCLUDE,
      orderBy: [{ round: 'asc' }, { scheduled_at: 'asc' }],
    });
  }

  async findOne(id: string) {
    const match = await this.prisma.match.findUnique({
      where: { id },
      include: {
        ...MATCH_INCLUDE,
        events: {
          include: {
            team: { select: { id: true, name: true } },
            player: { select: { id: true, full_name: true, avatar_url: true, position: true } },
          },
          orderBy: { minute: 'asc' },
        },
      },
    });
    if (!match) throw new NotFoundException('Match introuvable');
    const teamIds = [match.home_team_id, match.away_team_id].filter((teamId): teamId is string => Boolean(teamId));
    const members = teamIds.length
      ? await this.prisma.teamMember.findMany({
          where: { team_id: { in: teamIds }, status: 'active' },
          select: {
            team_id: true,
            jersey_num: true,
            role: true,
            user: { select: { id: true, full_name: true, avatar_url: true, position: true, city: true } },
          },
          orderBy: { joined_at: 'asc' },
        })
      : [];
    return {
      ...match,
      squads: {
        home: members.filter((member) => member.team_id === match.home_team_id),
        away: members.filter((member) => member.team_id === match.away_team_id),
      },
    };
  }

  /** L'utilisateur est-il capitaine de l'équipe (coach_id ou membre capitaine actif) ou staff ? */
  private async canManageTeam(teamId: string, user: UserPayload): Promise<boolean> {
    const isStaff = !['player', 'fan'].includes((user.role ?? '').toLowerCase());
    if (isStaff) return true;
    const team = await this.prisma.team.findUnique({ where: { id: teamId }, select: { coach_id: true } });
    if (team?.coach_id === user.id) return true;
    const captain = await this.prisma.teamMember.findFirst({
      where: { team_id: teamId, user_id: user.id, role: 'captain', status: 'active' },
      select: { id: true },
    });
    return !!captain;
  }

  /** L'utilisateur est-il LE capitaine de l'équipe (coach_id ou membre capitaine) ? (staff exclu) */
  private async isTeamCaptain(teamId: string, user: UserPayload): Promise<boolean> {
    const team = await this.prisma.team.findUnique({ where: { id: teamId }, select: { coach_id: true } });
    if (team?.coach_id === user.id) return true;
    const captain = await this.prisma.teamMember.findFirst({
      where: { team_id: teamId, user_id: user.id, role: 'captain', status: 'active' },
      select: { id: true },
    });
    return !!captain;
  }

  /** Compositions des deux équipes d'un match (publiées, + brouillon du capitaine). */
  async getLineups(matchId: string, user: UserPayload) {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: {
        id: true, scheduled_at: true,
        home_team: { select: { id: true, name: true, primary_color: true, secondary_color: true } },
        away_team: { select: { id: true, name: true, primary_color: true, secondary_color: true } },
        lineups: { select: { team_id: true, formation: true, players: true, published_at: true } },
      },
    });
    if (!match) throw new NotFoundException('Match introuvable');

    // Avatars ET vrais noms des joueurs cités dans les compos (par user_id).
    // Le `name` stocké dans la compo est un snapshot texte (potentiellement
    // saisi à la main) : pour les joueurs reliés à un compte réel, on affiche
    // toujours le nom du profil à jour, et on ne garde le snapshot qu'en repli
    // (joueurs fictifs sans user_id).
    const allPlayers = match.lineups.flatMap((l) => (Array.isArray(l.players) ? (l.players as LineupPlayerInput[]) : []));
    const userIds = [...new Set(allPlayers.map((p) => p?.user_id).filter((v): v is string => !!v))];
    const avatarById = new Map<string, string | null>();
    const nameById = new Map<string, string>();
    if (userIds.length) {
      const profiles = await this.prisma.profile.findMany({
        where: { id: { in: userIds } },
        select: { id: true, avatar_url: true, full_name: true, username: true },
      });
      profiles.forEach((p) => {
        avatarById.set(p.id, p.avatar_url);
        const real = p.full_name?.trim() || p.username?.trim();
        if (real) nameById.set(p.id, real);
      });
    }

    const build = async (
      team: { id: string; name: string; primary_color: string | null; secondary_color: string | null } | null,
      isHome: boolean,
    ) => {
      if (!team) return null;
      const row = match.lineups.find((l) => l.team_id === team.id) ?? null;
      // Le capitaine de l'équipe OU le staff/admin (pour faciliter les tests).
      const editable = await this.canManageTeam(team.id, user);
      const published = !!row?.published_at;
      // Enrichit chaque joueur avec sa photo de profil.
      const players = row && Array.isArray(row.players)
        ? (row.players as LineupPlayerInput[]).map((p) => ({
            ...p,
            // Nom réel du profil si le joueur est un compte ; sinon nom saisi.
            name: (p?.user_id && nameById.get(p.user_id)) || p?.name,
            avatar_url: p?.user_id ? avatarById.get(p.user_id) ?? null : null,
          }))
        : [];
      // Visible : composition publiée, ou brouillon si l'utilisateur gère l'équipe.
      const lineup = row && (published || editable)
        ? { formation: row.formation, players, published }
        : null;
      // Maillot : l'équipe à domicile porte sa couleur principale, l'équipe à
      // l'extérieur sa couleur secondaire (repli sur la principale puis défaut).
      const jersey_color = isHome
        ? (team.primary_color || '#1E7A3A')
        : (team.secondary_color || team.primary_color || '#F7921E');
      return { team, is_home: isHome, jersey_color, editable, lineup };
    };

    return {
      kickoff: match.scheduled_at,
      home: await build(match.home_team, true),
      away: await build(match.away_team, false),
    };
  }

  /** Publication / mise à jour de la composition d'une équipe par son capitaine. */
  async upsertLineup(
    matchId: string,
    user: UserPayload,
    dto: { team_id?: string; formation?: string; players?: LineupPlayerInput[]; publish?: boolean },
  ) {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { id: true, home_team_id: true, away_team_id: true, status: true },
    });
    if (!match) throw new NotFoundException('Match introuvable');
    if (['finished', 'TERMINÉ', 'completed'].includes(match.status)) {
      throw new BadRequestException('Le match est terminé : la composition n’est plus modifiable.');
    }

    // Détermine l'équipe cible : celle fournie (parmi les 2), sinon celle que gère l'utilisateur.
    const teamIds = [match.home_team_id, match.away_team_id];
    let teamId = dto.team_id && teamIds.includes(dto.team_id) ? dto.team_id : undefined;
    if (!teamId) {
      for (const id of teamIds) {
        if (await this.canManageTeam(id, user)) { teamId = id; break; }
      }
    }
    if (!teamId) throw new ForbiddenException('Tu dois être capitaine d’une des deux équipes pour publier la composition.');
    if (!(await this.canManageTeam(teamId, user))) {
      throw new ForbiddenException('Seul le capitaine de cette équipe peut publier sa composition.');
    }

    const players = (Array.isArray(dto.players) ? dto.players : [])
      .filter((p) => (p?.name ?? '').trim().length > 0)
      .slice(0, 30)
      .map((p) => ({
        name: String(p.name).trim().slice(0, 60),
        role: p.role === 'sub' ? 'sub' : 'starter',
        number: typeof p.number === 'number' ? p.number : null,
        position: p.position ? String(p.position).slice(0, 24) : null,
        user_id: p.user_id ?? null,
      }));

    const data = {
      formation: dto.formation?.trim().slice(0, 16) || null,
      players,
      published_at: dto.publish ? new Date() : null,
      updated_at: new Date(),
    };

    const lineup = await this.prisma.matchLineup.upsert({
      where: { match_id_team_id: { match_id: matchId, team_id: teamId } },
      create: { match_id: matchId, team_id: teamId, ...data },
      update: data,
    });

    // À la publication, notifier les membres de l'équipe.
    if (dto.publish) {
      const memberIds = await this.matchMemberIds(teamId, null);
      await this.notifications.notify(memberIds, {
        type: 'match_lineup',
        title: 'Composition publiée',
        body: 'La composition de ton équipe pour le prochain match est disponible.',
        data: { match_id: matchId, team_id: teamId },
      });
    }

    return lineup;
  }

  async create(dto: CreateMatchDto) {
    if (dto.home_team_id === dto.away_team_id) {
      throw new BadRequestException('Une équipe ne peut pas jouer contre elle-même');
    }
    const match = await this.prisma.match.create({
      data: {
        tournament_id: dto.tournament_id,
        home_team_id: dto.home_team_id,
        away_team_id: dto.away_team_id,
        scheduled_at: new Date(dto.scheduled_at),
        round: dto.round,
        venue: dto.venue,
        referee_id: dto.referee_id,
        referee_name: dto.referee_name?.trim() || null,
        status: dto.status ?? 'PROGRAMMÉ',
      },
      include: MATCH_INCLUDE,
    });

    const memberIds = await this.matchMemberIds(match.home_team_id, match.away_team_id);
    const when = match.scheduled_at
      ? new Date(match.scheduled_at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    await this.notifications.notify(memberIds, {
      type: 'match_scheduled',
      title: 'Nouveau match programmé',
      body: `${match.home_team?.name ?? 'Domicile'} vs ${match.away_team?.name ?? 'Extérieur'}${when ? ` — ${when}` : ''}.`,
      data: { match_id: match.id, tournament_id: match.tournament_id },
    });

    return match;
  }

  async update(id: string, dto: UpdateMatchDto) {
    await this.ensureExists(id);
    return this.prisma.match.update({
      where: { id },
      data: {
        ...(dto.scheduled_at ? { scheduled_at: new Date(dto.scheduled_at) } : {}),
        ...(dto.round !== undefined ? { round: dto.round } : {}),
        ...(dto.venue !== undefined ? { venue: dto.venue } : {}),
        ...(dto.referee_id !== undefined ? { referee_id: dto.referee_id } : {}),
        ...(dto.referee_name !== undefined ? { referee_name: dto.referee_name?.trim() || null } : {}),
        ...(dto.status ? { status: dto.status } : {}),
        updated_at: new Date(),
      },
      include: MATCH_INCLUDE,
    });
  }

  /**
   * Assignation AUTOMATIQUE des contrôleurs pour une journée (round) d'un
   * tournoi. Répartit les matchs entre TOUS les comptes contrôleur de façon
   * équilibrée (le moins chargé d'abord) et en évitant qu'un même contrôleur
   * soit sur deux matchs à la MÊME heure (en fonction du programme).
   *
   * - `reassign = false` (défaut) : ne touche qu'aux matchs SANS contrôleur —
   *   les assignations manuelles déjà faites sont conservées.
   * - `reassign = true` : réinitialise et réassigne TOUTE la journée.
   *
   * Retourne un résumé explicite (assignés, non couverts, avertissements).
   */
  async autoAssignControllers(
    tournamentId: string,
    round: number,
    reassign = false,
  ): Promise<{
    round: number;
    total: number;
    controllers: number;
    assigned: number;
    skipped: number;
    assignments: { match_id: string; label: string; time: string | null; controller: string }[];
    warnings: string[];
  }> {
    if (!tournamentId) throw new BadRequestException('Tournoi manquant.');
    if (round === undefined || round === null || Number.isNaN(Number(round)))
      throw new BadRequestException('Journée manquante.');

    const matches = await this.prisma.match.findMany({
      where: { tournament_id: tournamentId, round: Number(round) },
      select: {
        id: true,
        scheduled_at: true,
        referee_id: true,
        home_team: { select: { name: true } },
        away_team: { select: { name: true } },
      },
      orderBy: { scheduled_at: 'asc' },
    });

    if (matches.length === 0)
      throw new BadRequestException(`Aucun match sur la journée ${round}.`);

    const controllers = await this.prisma.profile.findMany({
      where: { role: 'CONTROLEUR' },
      select: { id: true, full_name: true, username: true },
      orderBy: { full_name: 'asc' },
    });

    const warnings: string[] = [];
    if (controllers.length === 0) {
      return {
        round: Number(round),
        total: matches.length,
        controllers: 0,
        assigned: 0,
        skipped: matches.length,
        assignments: [],
        warnings: [
          'Aucun compte contrôleur disponible. Crée d’abord des comptes contrôleur pour pouvoir les assigner.',
        ],
      };
    }

    const nameOf = (c: { full_name: string | null; username: string | null }) =>
      c.full_name?.trim() || c.username?.trim() || 'Contrôleur';

    // Charge courante par contrôleur (matchs de CETTE journée déjà à sa charge)
    // et occupation par créneau horaire, pour éviter les doublons d'horaire.
    const load = new Map<string, number>(controllers.map((c) => [c.id, 0]));
    const usedBySlot = new Map<string, Set<string>>();
    const slotKey = (d: Date | null) => (d ? new Date(d).toISOString() : 'sans-heure');

    for (const m of matches) {
      if (m.referee_id && load.has(m.referee_id)) {
        load.set(m.referee_id, (load.get(m.referee_id) ?? 0) + 1);
        const k = slotKey(m.scheduled_at);
        if (!usedBySlot.has(k)) usedBySlot.set(k, new Set());
        usedBySlot.get(k)!.add(m.referee_id);
      }
    }

    const targets = reassign ? matches : matches.filter((m) => !m.referee_id);
    const assignments: { match_id: string; label: string; time: string | null; controller: string }[] = [];
    let assigned = 0;

    for (const m of targets) {
      const k = slotKey(m.scheduled_at);
      const used = usedBySlot.get(k) ?? new Set<string>();
      // Contrôleur le MOINS chargé et non déjà occupé sur ce créneau.
      const candidate = [...controllers]
        .filter((c) => !used.has(c.id))
        .sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0))[0];

      const label = `${m.home_team?.name ?? '—'} vs ${m.away_team?.name ?? '—'}`;
      const time = m.scheduled_at
        ? new Date(m.scheduled_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
        : null;

      if (!candidate) {
        warnings.push(
          `${label}${time ? ` (${time})` : ''} : pas assez de contrôleurs libres sur ce créneau — laissé sans contrôleur.`,
        );
        continue;
      }

      await this.prisma.match.update({
        where: { id: m.id },
        data: { referee_id: candidate.id, updated_at: new Date() },
      });

      load.set(candidate.id, (load.get(candidate.id) ?? 0) + 1);
      used.add(candidate.id);
      usedBySlot.set(k, used);
      assigned += 1;
      assignments.push({ match_id: m.id, label, time, controller: nameOf(candidate) });
    }

    const skipped = matches.length - matches.filter((m) => m.referee_id).length - assigned;
    return {
      round: Number(round),
      total: matches.length,
      controllers: controllers.length,
      assigned,
      skipped: Math.max(0, skipped),
      assignments,
      warnings,
    };
  }

  /** Changement de statut avec horodatage automatique (coup d'envoi / fin). */
  async changeStatus(id: string, dto: ChangeMatchStatusDto, user: UserPayload) {
    await this.assertControlAuthority(id, user);
    const data: Record<string, unknown> = { status: dto.status, updated_at: new Date() };
    if (dto.status === 'EN_COURS') data.started_at = new Date();
    if (dto.status === 'TERMINÉ' || dto.status === 'VALIDÉ') data.finished_at = new Date();
    const match = await this.prisma.match.update({ where: { id }, data, include: MATCH_INCLUDE });

    // Résultat validé → notifier les deux équipes avec le score.
    if (dto.status === 'VALIDÉ' || dto.status === 'TERMINÉ') {
      const memberIds = await this.matchMemberIds(match.home_team_id, match.away_team_id);
      await this.notifications.notify(memberIds, {
        type: 'match_result',
        title: 'Résultat du match',
        body: `${match.home_team?.name ?? 'Domicile'} ${match.home_score ?? 0} - ${match.away_score ?? 0} ${match.away_team?.name ?? 'Extérieur'}.`,
        data: { match_id: match.id, tournament_id: match.tournament_id },
      });

      // Tournoi à élimination : propager le vainqueur dans le tableau.
      const bracketResult = await this.bracket.onMatchDecided({
        id: match.id,
        home_team_id: match.home_team_id,
        away_team_id: match.away_team_id,
        home_score: match.home_score ?? 0,
        away_score: match.away_score ?? 0,
        tournament_id: match.tournament_id,
      });
      if (bracketResult.tie) {
        return { ...match, bracket_tie: true };
      }
    }

    return match;
  }

  async remove(id: string) {
    await this.ensureExists(id);
    await this.prisma.match.delete({ where: { id } });
    return { ok: true };
  }

  // ─── Événements de match ─────────────────────────────────────────────────
  getEvents(matchId: string) {
    return this.prisma.matchEvent.findMany({
      where: { match_id: matchId },
      include: {
        team: { select: { id: true, name: true } },
        player: { select: { id: true, full_name: true, avatar_url: true, position: true } },
      },
      orderBy: { minute: 'asc' },
    });
  }

  /** Ajoute un événement. Un but incrémente le score (et crée la passe décisive). */
  async addEvent(matchId: string, dto: CreateEventDto, user: UserPayload) {
    await this.assertControlAuthority(matchId, user);
    const match = await this.prisma.match.findUnique({ where: { id: matchId } });
    if (!match) throw new NotFoundException('Match introuvable');

    // BUT, PENALTY (but sur penalty) et CSC comptent au score.
    const isGoal = dto.type === 'BUT' || dto.type === 'PENALTY' || dto.type === 'CSC';

    return this.prisma.$transaction(async (tx) => {
      const event = await tx.matchEvent.create({
        data: {
          match_id: matchId,
          team_id: dto.team_id,
          player_id: dto.player_id,
          type: dto.type,
          minute: dto.minute,
          note: dto.note,
        },
      });

      // Passe décisive → événement PASSE additionnel.
      if (dto.type === 'BUT' && dto.assist_player_id) {
        await tx.matchEvent.create({
          data: {
            match_id: matchId,
            team_id: dto.team_id,
            player_id: dto.assist_player_id,
            type: 'PASSE',
            minute: dto.minute,
          },
        });
      }

      // Mise à jour du score. Un CSC compte pour l'équipe adverse.
      if (isGoal) {
        const scoringTeamIsHome =
          dto.type === 'CSC'
            ? dto.team_id === match.away_team_id
            : dto.team_id === match.home_team_id;
        await tx.match.update({
          where: { id: matchId },
          data: scoringTeamIsHome
            ? { home_score: { increment: 1 } }
            : { away_score: { increment: 1 } },
        });
      }

      return event;
    });
  }

  /** Supprime un événement (et décrémente le score si c'était un but). */
  async removeEvent(matchId: string, eventId: string, user: UserPayload) {
    await this.assertControlAuthority(matchId, user);
    const event = await this.prisma.matchEvent.findFirst({
      where: { id: eventId, match_id: matchId },
    });
    if (!event) throw new NotFoundException('Événement introuvable');
    const match = await this.prisma.match.findUnique({ where: { id: matchId } });

    return this.prisma.$transaction(async (tx) => {
      await tx.matchEvent.delete({ where: { id: eventId } });
      if ((event.type === 'BUT' || event.type === 'PENALTY' || event.type === 'CSC') && match) {
        const scoringTeamIsHome =
          event.type === 'CSC'
            ? event.team_id === match.away_team_id
            : event.team_id === match.home_team_id;
        await tx.match.update({
          where: { id: matchId },
          data: scoringTeamIsHome
            ? { home_score: { decrement: 1 } }
            : { away_score: { decrement: 1 } },
        });
      }
      return { ok: true };
    });
  }

  // ─── Top buteurs / passeurs d'un tournoi ─────────────────────────────────
  async topScorers(tournamentId: string) {
    const matches = await this.prisma.match.findMany({
      where: { tournament_id: tournamentId },
      select: { id: true },
    });
    const matchIds = matches.map((m) => m.id);
    if (matchIds.length === 0) return { scorers: [], assisters: [] };

    const build = async (types: string[]) => {
      const rows = await this.prisma.matchEvent.groupBy({
        by: ['player_id'],
        where: { match_id: { in: matchIds }, type: { in: types }, player_id: { not: null } },
        _count: { player_id: true },
      });
      const playerIds = rows.flatMap((row) => row.player_id ? [row.player_id] : []);
      const players = playerIds.length
        ? await this.prisma.profile.findMany({
            where: { id: { in: playerIds } },
            select: { id: true, full_name: true, avatar_url: true },
          })
        : [];
      const playersById = new Map(players.map((player) => [player.id, player]));
      return rows
        .map((row) => ({
          player: row.player_id ? playersById.get(row.player_id) ?? null : null,
          count: row._count.player_id,
        }))
        .filter((x) => x.player)
        .sort((a, b) => b.count - a.count)
        .slice(0, 10);
    };

    // Un but sur penalty compte pour le buteur ; le CSC (but contre son camp)
    // n'est pas crédité au joueur.
    return { scorers: await build(['BUT', 'PENALTY']), assisters: await build(['PASSE']) };
  }

  private async ensureExists(id: string) {
    const m = await this.prisma.match.findUnique({ where: { id }, select: { id: true } });
    if (!m) throw new NotFoundException('Match introuvable');
  }

  /**
   * Contrôle d'un match : autorisé UNIQUEMENT au contrôleur désigné pour CE match
   * (`referee_id`), ou au SUPER_ADMIN (superviseur). Tout autre compte — même un
   * autre contrôleur non assigné — est refusé.
   */
  private async assertControlAuthority(matchId: string, user: UserPayload) {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { id: true, referee_id: true },
    });
    if (!match) throw new NotFoundException('Match introuvable');
    if ((user.role ?? '').toUpperCase() === 'SUPER_ADMIN') return match;
    if (match.referee_id && match.referee_id === user.id) return match;
    throw new ForbiddenException(
      match.referee_id
        ? 'Seul le contrôleur désigné pour ce match peut le contrôler.'
        : 'Aucun contrôleur n’a été désigné pour ce match. Contacte un administrateur.',
    );
  }


  /* ─── Contrôle du match (contrôleur + phase de déroulement) ─────────────
     Les colonnes `controller_name` et `phase` sont accédées en SQL brut pour
     éviter une régénération du client Prisma. */

  async getControl(id: string, user: UserPayload): Promise<{
    controller_name: string | null;
    referee_name: string | null;
    phase: string | null;
    status: string;
    is_paused: boolean;
    added_time_first: number | null;
    added_time_second: number | null;
  }> {
    await this.assertControlAuthority(id, user);
    const rows = await this.prisma.$queryRaw<
      {
        controller_name: string | null;
        referee_name: string | null;
        phase: string | null;
        status: string;
        is_paused: boolean;
        added_time_first: number | null;
        added_time_second: number | null;
      }[]
    >`SELECT controller_name, referee_name, phase, status, is_paused, added_time_first, added_time_second FROM matches WHERE id = ${id}::uuid`;
    return rows[0];
  }

  /** Bascule « arrêt de jeu » ↔ « reprise ». La phase (mi-temps en cours) est
   *  conservée : on stocke seulement l'état pause à part. */
  async setPaused(id: string, paused: boolean, user: UserPayload) {
    await this.assertControlAuthority(id, user);
    await this.prisma.$executeRaw`
      UPDATE matches SET is_paused = ${paused}, updated_at = now() WHERE id = ${id}::uuid
    `;
    return this.getControl(id, user);
  }

  /** Minutes de temps additionnel pour une mi-temps (half = 1 ou 2). */
  async setAddedTime(id: string, half: number, minutes: number | null, user: UserPayload) {
    await this.assertControlAuthority(id, user);
    const value = minutes == null ? null : Math.max(0, Math.min(30, Math.trunc(minutes)));
    if (half === 1) {
      await this.prisma.$executeRaw`
        UPDATE matches SET added_time_first = ${value}, updated_at = now() WHERE id = ${id}::uuid
      `;
    } else if (half === 2) {
      await this.prisma.$executeRaw`
        UPDATE matches SET added_time_second = ${value}, updated_at = now() WHERE id = ${id}::uuid
      `;
    } else {
      throw new BadRequestException('Mi-temps invalide (attendu 1 ou 2).');
    }
    return this.getControl(id, user);
  }

  /**
   * Enregistre le contrôleur DÉSIGNÉ comme contrôleur du match. Le nom n'est plus
   * saisi librement : il est dérivé du COMPTE connecté (non falsifiable).
   */
  async setController(id: string, user: UserPayload) {
    await this.assertControlAuthority(id, user);
    const profile = await this.prisma.profile.findUnique({
      where: { id: user.id },
      select: { full_name: true, username: true },
    });
    const name = (profile?.full_name?.trim() || profile?.username?.trim() || 'Contrôleur');
    await this.prisma.$executeRaw`
      UPDATE matches SET controller_name = ${name}, updated_at = now() WHERE id = ${id}::uuid
    `;
    return { controller_name: name };
  }

  /**
   * Inscrit l'ARBITRE DE TERRAIN (nom libre) : ce n'est pas le contrôleur.
   * Le contrôleur désigné note les faits de match ; l'arbitre officie sur le
   * terrain. Admins/opérateurs libres, contrôleur limité à SON match.
   */
  async setRefereeName(id: string, refereeName: string | null, user: UserPayload) {
    const role = (user.role ?? '').toUpperCase();
    if (role === 'CONTROLEUR') {
      await this.assertControlAuthority(id, user);
    } else {
      await this.ensureExists(id);
    }
    const name = refereeName?.trim() || null;
    await this.prisma.$executeRaw`
      UPDATE matches SET referee_name = ${name}, updated_at = now() WHERE id = ${id}::uuid
    `;
    return { referee_name: name };
  }

  // Phases autorisées → effet éventuel sur le statut du match.
  private static readonly PHASE_STATUS: Record<string, string> = {
    PREMIERE_MP: ", status = 'EN_COURS', started_at = COALESCE(started_at, now())",
    ARRET_JEU: '',
    ADDITIONNEL_1: '',
    MI_TEMPS: '',
    DEUXIEME_MP: '',
    ADDITIONNEL_2: '',
    TERMINE: ", status = 'TERMINÉ', finished_at = now()",
  };

  async setPhase(id: string, phase: string, user: UserPayload) {
    await this.assertControlAuthority(id, user);
    const extra = MatchesService.PHASE_STATUS[phase];
    if (extra === undefined) throw new BadRequestException('Phase invalide');
    // `phase` est validé par whitelist, `extra` provient de branches contrôlées,
    // `id` est paramétré → requête sûre.
    await this.prisma.$executeRawUnsafe(
      `UPDATE matches SET phase = $1, updated_at = now()${extra} WHERE id = $2::uuid`,
      phase,
      id,
    );
    return this.getControl(id, user);
  }
}

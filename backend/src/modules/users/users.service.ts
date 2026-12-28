import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { SupabaseService } from '../auth/supabase.service';
import type { UpdateUserDto } from './dto/update-user.dto';
import type { UserPayload } from '../../common/types/user-payload.type';
import { normalizeProfileRole, type AdminRole } from '../../common/access/roles';
import { AnalyticsService } from '../analytics/analytics.service';
import type { CreateAdminInvitationDto } from './dto/create-admin-invitation.dto';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly analytics: AnalyticsService,
  ) {}

  async getMe(user: UserPayload) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: user.id },
    });
    if (!profile) throw new NotFoundException('Profil introuvable');
    return profile;
  }

  /** Liste des utilisateurs (admin BO). */
  /**
   * Liste des comptes filtrée par GROUPE logique (et non par rôle brut) :
   *  - players  : utilisateurs de l'app (hors admins et partenaires) — défaut
   *  - captains : capitaines d'équipe (coachs)
   *  - partners : propriétaires de terrain + accès partenaires délégués
   *  - admins   : comptes du back-office
   *  - all      : tout le monde
   */
  /**
   * Liste filtrée des comptes pour le back-office. Groupes :
   *  - users     : tous les utilisateurs de l'app (ni admin, ni partenaire) — défaut
   *  - players   : utilisateurs membres d'au moins une équipe (jouent en ligue)
   *  - captains  : capitaines d'équipe (coachs)
   *  - reservers : utilisateurs sans équipe (réservent uniquement des terrains)
   *  - partners  : propriétaires de terrain + accès partenaires délégués
   *  - admins    : comptes du back-office
   *  - all       : tout le monde
   * Chaque compte est annoté `is_partner` / `is_captain` pour l'affichage.
   */
  async findAll(query: { role?: string; search?: string }) {
    const group = (query.role ?? 'users').toLowerCase();
    const search = query.search?.trim();
    const searchWhere = search ? { full_name: { contains: search, mode: 'insensitive' as const } } : {};

    const adminRoles = ['SUPER_ADMIN', 'ADMIN', 'CONTROLEUR', 'SUPPORT', 'OPERATEUR'];

    // Ensembles de référence, toujours calculés pour pouvoir annoter les lignes.
    const [admins, owners, accesses, coaches] = await Promise.all([
      this.prisma.profile.findMany({ where: { role: { in: adminRoles } }, select: { id: true } }),
      this.prisma.terrain.findMany({ distinct: ['partner_id'], select: { partner_id: true } }),
      this.prisma.partnerAccess.findMany({ select: { user_id: true } }).catch(() => [] as { user_id: string }[]),
      this.prisma.team.findMany({ where: { coach_id: { not: null } }, distinct: ['coach_id'], select: { coach_id: true } }),
    ]);
    const partnerIds = new Set<string>([...owners.map((o) => o.partner_id), ...accesses.map((a) => a.user_id)]);
    const adminIds = new Set<string>(admins.map((a) => a.id));
    const captainIds = new Set<string>(coaches.map((c) => c.coach_id).filter((id): id is string => !!id));
    const nonAppUsers = { notIn: [...new Set([...adminIds, ...partnerIds])] };

    let where: Record<string, unknown>;
    switch (group) {
      case 'admins':
      case 'admin':
        where = { ...searchWhere, role: { in: adminRoles } };
        break;
      case 'all':
        where = { ...searchWhere };
        break;
      case 'partners':
      case 'partner':
        where = { ...searchWhere, id: { in: [...partnerIds] } };
        break;
      case 'captains':
      case 'captain':
        where = { ...searchWhere, id: { in: [...captainIds] } };
        break;
      case 'players':
        // Joueurs : utilisateurs de l'app membres d'au moins une équipe active.
        where = { ...searchWhere, id: nonAppUsers, team_members: { some: { status: 'active' } } };
        break;
      case 'reservers':
        // Réservent uniquement : utilisateurs de l'app SANS équipe.
        where = { ...searchWhere, id: nonAppUsers, team_members: { none: { status: 'active' } } };
        break;
      case 'users':
      default:
        // Tous les utilisateurs de l'app (ni admin, ni partenaire).
        where = { ...searchWhere, id: nonAppUsers };
        break;
    }

    const rows = await this.prisma.profile.findMany({
      where,
      select: {
        id: true,
        full_name: true,
        username: true,
        avatar_url: true,
        role: true,
        position: true,
        city: true,
        created_at: true,
        _count: { select: { team_members: true, reservations: true } },
      },
      orderBy: { created_at: 'desc' },
    });

    return rows.map((u) => ({
      ...u,
      is_partner: partnerIds.has(u.id),
      is_captain: captainIds.has(u.id),
    }));
  }

  findAdminMembers() {
    return this.prisma.profile.findMany({
      where: { role: { in: ['SUPER_ADMIN', 'ADMIN', 'CONTROLEUR', 'SUPPORT', 'OPERATEUR', 'FINANCE'] } },
      select: { id: true, full_name: true, username: true, avatar_url: true, role: true, created_at: true, updated_at: true },
      orderBy: [{ role: 'asc' }, { created_at: 'asc' }],
    });
  }

  /**
   * Comptes CONTRÔLEUR uniquement — seuls habilités à contrôler un match et
   * saisir un score. Sert à l'assignation du contrôleur dans le calendrier.
   */
  findControllers() {
    return this.prisma.profile.findMany({
      where: { role: 'CONTROLEUR' },
      select: { id: true, full_name: true, username: true, avatar_url: true, role: true },
      orderBy: { full_name: 'asc' },
    });
  }

  async inviteAdmin(dto: CreateAdminInvitationDto) {
    const email = dto.email.trim().toLowerCase();
    // Lien de retour après clic sur l'e-mail → page où l'on définit le mot de passe.
    const adminUrl = (process.env.ADMIN_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
    const redirectTo = `${adminUrl}/reset-password`;

    let authUserId = await this.findAuthUserIdByEmail(email);
    // 'invited' = nouveau compte créé ; 'password_setup' = compte déjà existant
    // (ex. utilisateur mobile) à qui on envoie un lien pour définir un mot de passe BO.
    let mode: 'invited' | 'password_setup' = 'invited';

    if (!authUserId) {
      const { data, error } = await this.supabase.client.auth.admin.inviteUserByEmail(email, {
        data: { full_name: dto.fullName.trim() },
        redirectTo,
      });
      if (error || !data.user) {
        // Cet appel exige la clé service_role. Un échec ici pointe presque
        // toujours vers SUPABASE_SERVICE_ROLE_KEY (mauvaise clé/projet).
        throw new ServiceUnavailableException(
          `Impossible d’envoyer l’invitation administrateur${error?.message ? ` (${error.message})` : ''}. Vérifie la clé service_role du backend.`,
        );
      }
      authUserId = data.user.id;
      mode = 'invited';
    } else {
      // Le compte existe (souvent un utilisateur mobile créé par OTP, sans mot de
      // passe) : on lui envoie TOUJOURS un lien pour établir un mot de passe BO,
      // afin qu'il puisse se connecter au back-office même si l'e-mail existe déjà.
      const { error } = await this.supabase.client.auth.resetPasswordForEmail(email, {
        redirectTo,
      });
      if (error) {
        throw new ServiceUnavailableException(
          `Impossible d’envoyer le lien d’accès${error?.message ? ` (${error.message})` : ''}. Vérifie la clé service_role du backend.`,
        );
      }
      mode = 'password_setup';
    }

    const profile = await this.prisma.profile.upsert({
      where: { id: authUserId },
      create: { id: authUserId, full_name: dto.fullName.trim(), username: dto.username?.trim() || null, role: dto.role },
      update: {
        full_name: dto.fullName.trim(),
        ...(dto.username?.trim() ? { username: dto.username.trim() } : {}),
        role: dto.role,
        updated_at: new Date(),
      },
      select: { id: true, full_name: true, username: true, role: true },
    });
    // invitationSent reste true dans les deux cas : un lien e-mail part toujours.
    return { ...profile, invitationSent: true, mode };
  }

  async upsertOnLogin(user: UserPayload) {
    const profile = await this.prisma.profile.upsert({
      where: { id: user.id },
      create: {
        id: user.id,
        full_name: null,
        role: 'player',
      },
      update: {},
    });
    await this.recordActivity(user, 'LOGIN');
    return profile;
  }

  /**
   * Équipes dont je suis capitaine, avec leurs membres actifs — pour choisir
   * un successeur avant de supprimer mon compte (A8). Une équipe sans autre
   * membre n'a pas besoin de successeur : elle sera supprimée/anonymisée
   * avec le compte (voir deleteMe).
   */
  async getMyCaptaincies(user: UserPayload) {
    const teams = await this.prisma.team.findMany({
      where: { coach_id: user.id },
      select: {
        id: true,
        name: true,
        members: {
          where: { status: 'active', user_id: { not: user.id } },
          select: {
            user: { select: { id: true, full_name: true, avatar_url: true } },
          },
          orderBy: { created_at: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });
    return teams.map((team) => ({
      id: team.id,
      name: team.name,
      members: team.members.map((member) => member.user),
    }));
  }

  /**
   * Résumé personnel du joueur connecté pour l'accueil mobile : ses équipes,
   * ses prochains matchs, ses ligues, ses stats et le nb de notifications non
   * lues. Tout est strictement rattaché au compte connecté.
   */
  async getSummary(user: UserPayload) {
    const memberships = await this.prisma.teamMember.findMany({
      where: { user_id: user.id, status: 'active' },
      select: { team_id: true },
    });
    const teamIds = memberships.map((m) => m.team_id);

    const [teams, upcomingMatches, tournamentTeams, goals, assists, matchesPlayed, unreadNotifications] =
      await Promise.all([
        teamIds.length
          ? this.prisma.team.findMany({
              where: { id: { in: teamIds } },
              select: { id: true, name: true, logo_url: true, primary_color: true },
            })
          : Promise.resolve([]),
        teamIds.length
          ? this.prisma.match.findMany({
              where: {
                OR: [{ home_team_id: { in: teamIds } }, { away_team_id: { in: teamIds } }],
                scheduled_at: { gte: new Date() },
                status: { in: ['PROGRAMMÉ', 'PUBLIÉ', 'EN_COURS'] },
              },
              include: {
                home_team: { select: { id: true, name: true, primary_color: true } },
                away_team: { select: { id: true, name: true, primary_color: true } },
                tournament: { select: { id: true, name: true } },
              },
              orderBy: { scheduled_at: 'asc' },
              take: 5,
            })
          : Promise.resolve([]),
        teamIds.length
          ? this.prisma.tournamentTeam.findMany({
              where: { team_id: { in: teamIds } },
              include: { tournament: { select: { id: true, name: true, status: true } } },
            })
          : Promise.resolve([]),
        this.prisma.matchEvent.count({ where: { player_id: user.id, type: { in: ['BUT', 'PENALTY'] } } }),
        this.prisma.matchEvent.count({ where: { player_id: user.id, type: 'PASSE' } }),
        teamIds.length
          ? this.prisma.match.count({
              where: {
                OR: [{ home_team_id: { in: teamIds } }, { away_team_id: { in: teamIds } }],
                status: { in: ['TERMINÉ', 'VALIDÉ'] },
              },
            })
          : Promise.resolve(0),
        this.prisma.notification.count({ where: { user_id: user.id, read: false } }),
      ]);

    const leaguesMap = new Map<string, { id: string; name: string; status: string }>();
    for (const tt of tournamentTeams) {
      if (tt.tournament) leaguesMap.set(tt.tournament.id, tt.tournament);
    }

    return {
      teams,
      upcomingMatches,
      leagues: Array.from(leaguesMap.values()),
      stats: { goals, assists, teamsCount: teams.length, matchesPlayed, tournamentsCount: leaguesMap.size },
      unreadNotifications,
    };
  }

  /** Flux d'activité perso : buts, passes et cartons du joueur, plus récents d'abord. */
  async getMyActivity(user: UserPayload) {
    const events = await this.prisma.matchEvent.findMany({
      where: { player_id: user.id },
      orderBy: [{ created_at: 'desc' }],
      take: 40,
      select: {
        id: true,
        type: true,
        minute: true,
        note: true,
        created_at: true,
        team_id: true,
        match: {
          select: {
            id: true,
            scheduled_at: true,
            home_team: { select: { id: true, name: true } },
            away_team: { select: { id: true, name: true } },
          },
        },
      },
    });
    return events.map((e) => {
      const opponent = e.match
        ? (e.team_id === e.match.home_team.id ? e.match.away_team.name : e.match.home_team.name)
        : null;
      return {
        id: e.id,
        type: e.type,
        minute: e.minute,
        note: e.note,
        created_at: e.created_at,
        match_id: e.match?.id ?? null,
        scheduled_at: e.match?.scheduled_at ?? null,
        opponent,
      };
    });
  }

  /**
   * Source unique de la fiche joueur dans le back-office.
   * Les données sportives détaillées sont conservées dans les métadonnées
   * Supabase du joueur (saisie mobile), tandis que l'identité et les stats
   * restent dans PostgreSQL. Le contrôleur lit donc la même fiche que le joueur.
   */
  async getPlayerCard(id: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { id },
      select: {
        id: true,
        full_name: true,
        username: true,
        avatar_url: true,
        position: true,
        city: true,
        bio: true,
        player_public: true,
        player_share_slug: true,
      },
    });
    if (!profile) throw new NotFoundException('Joueur introuvable');

    // Club actuel (première équipe active) — affiché sur la carte.
    const membership = await this.prisma.teamMember.findFirst({
      where: { user_id: id, status: 'active' },
      select: { team: { select: { id: true, name: true, logo_url: true, primary_color: true } } },
      orderBy: { created_at: 'asc' },
    });

    const [goals, assists, yellowCards, redCards, memberships] = await Promise.all([
      this.prisma.matchEvent.count({ where: { player_id: id, type: { in: ['BUT', 'PENALTY'] } } }),
      this.prisma.matchEvent.count({ where: { player_id: id, type: 'PASSE' } }),
      this.prisma.matchEvent.count({ where: { player_id: id, type: 'CARTON_JAUNE' } }),
      this.prisma.matchEvent.count({ where: { player_id: id, type: 'CARTON_ROUGE' } }),
      this.prisma.teamMember.findMany({ where: { user_id: id, status: 'active' }, select: { team_id: true } }),
    ]);
    const teamIds = memberships.map((membership) => membership.team_id);
    const matchesPlayed = teamIds.length
      ? await this.prisma.match.count({
          where: {
            status: { in: ['TERMINÉ', 'VALIDÉ'] },
            OR: [{ home_team_id: { in: teamIds } }, { away_team_id: { in: teamIds } }],
          },
        })
      : 0;

    let metadata: Record<string, unknown> = {};
    try {
      const { data, error } = await this.supabase.client.auth.admin.getUserById(id);
      if (!error && data.user?.user_metadata && typeof data.user.user_metadata === 'object') {
        metadata = data.user.user_metadata as Record<string, unknown>;
      }
    } catch {
      // La fiche BO reste disponible si le service Auth est temporairement indisponible.
    }
    const stringValue = (key: string) => typeof metadata[key] === 'string' ? metadata[key] : null;

    return {
      ...profile,
      current_team: membership?.team ?? null,
      player_profile: {
        birth_date: stringValue('birth_date'),
        height_cm: stringValue('height_cm'),
        weight_kg: stringValue('weight_kg'),
        preferred_foot: stringValue('preferred_foot'),
        secondary_position: stringValue('secondary_position'),
        level: stringValue('level'),
      },
      statistics: { matches_played: matchesPlayed, goals, assists, yellow_cards: yellowCards, red_cards: redCards },
    };
  }

  /**
   * Fiche PARTENAIRE pour le BO : identité + terrains gérés + volumétrie.
   * Les partenaires sont des comptes `fan` propriétaires d'un terrain (ou avec
   * un accès partenaire délégué) — ce ne sont PAS des joueurs, on ne renvoie
   * donc jamais de statistiques sportives.
   */
  async getPartnerCard(id: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { id },
      select: { id: true, full_name: true, username: true, avatar_url: true, city: true, created_at: true },
    });
    if (!profile) throw new NotFoundException('Partenaire introuvable');

    const [terrains, access] = await Promise.all([
      this.prisma.terrain.findMany({
        where: { partner_id: id },
        select: {
          id: true, name: true, city: true, address: true, surface: true,
          capacity: true, price_per_hour: true, commission_rate: true, is_active: true,
          _count: { select: { reservations: true } },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.partnerAccess.findMany({ where: { user_id: id }, select: { partner_id: true } }).catch(() => [] as { partner_id: string }[]),
    ]);

    const ownedTerrainIds = terrains.map((t) => t.id);
    const reservationsCount = ownedTerrainIds.length
      ? await this.prisma.reservation.count({ where: { terrain_id: { in: ownedTerrainIds } } })
      : 0;
    const activeCount = terrains.filter((t) => t.is_active).length;

    // Coordonnées depuis Supabase Auth (e-mail + téléphone).
    let email: string | null = null;
    let phone: string | null = null;
    try {
      const { data, error } = await this.supabase.client.auth.admin.getUserById(id);
      if (!error && data.user) {
        const rawEmail = data.user.email ?? null;
        // Compte sans e-mail réel : identifiant technique jamais affiché.
        email = rawEmail && rawEmail.toLowerCase().endsWith('@phone.gbonhifoot.app') ? null : rawEmail;
        phone = (data.user.phone || (data.user.user_metadata?.phone as string | undefined)) ?? null;
      }
    } catch {
      /* les coordonnées restent optionnelles */
    }

    return {
      id: profile.id,
      full_name: profile.full_name,
      username: profile.username,
      avatar_url: profile.avatar_url,
      city: profile.city,
      created_at: profile.created_at,
      email,
      phone,
      terrains: terrains.map((t) => ({
        id: t.id,
        name: t.name,
        city: t.city,
        address: t.address,
        surface: t.surface,
        capacity: t.capacity,
        price_per_hour: t.price_per_hour,
        commission_rate: t.commission_rate,
        is_active: t.is_active,
        reservations_count: t._count.reservations,
      })),
      stats: {
        terrains_count: terrains.length,
        active_terrains: activeCount,
        reservations_count: reservationsCount,
        delegated_access: access.length,
      },
    };
  }

  /**
   * Fiche ADMINISTRATEUR pour le BO : identité, rôle et statut du compte
   * (actif / invitation en attente, dernière connexion). Ce n'est pas un joueur.
   */
  async getAdminCard(id: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { id },
      select: { id: true, full_name: true, username: true, avatar_url: true, role: true, created_at: true },
    });
    if (!profile) throw new NotFoundException('Administrateur introuvable');

    let email: string | null = null;
    let lastSignInAt: string | null = null;
    let invitedAt: string | null = null;
    let confirmed = false;
    try {
      const { data, error } = await this.supabase.client.auth.admin.getUserById(id);
      if (!error && data.user) {
        email = data.user.email ?? null;
        lastSignInAt = data.user.last_sign_in_at ?? null;
        invitedAt = (data.user as { invited_at?: string }).invited_at ?? null;
        confirmed = !!(data.user.confirmed_at || data.user.email_confirmed_at);
      }
    } catch {
      /* coordonnées optionnelles si Auth indisponible */
    }

    return {
      id: profile.id,
      full_name: profile.full_name,
      username: profile.username,
      avatar_url: profile.avatar_url,
      role: profile.role,
      created_at: profile.created_at,
      email,
      last_sign_in_at: lastSignInAt,
      invited_at: invitedAt,
      confirmed,
      // « active » dès qu'une première connexion a eu lieu ; sinon l'invitation
      // n'a pas encore été acceptée.
      status: lastSignInAt ? 'active' : 'invited',
    };
  }

  /** Génère un slug unique pour la carte publique (base : username ou nom). */
  private async generateUniqueSlug(base: string): Promise<string> {
    const root = (base || 'joueur')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
      .slice(0, 24) || 'joueur';
    for (let i = 0; i < 12; i++) {
      const suffix = Math.random().toString(36).slice(2, 6);
      const slug = `${root}-${suffix}`;
      const exists = await this.prisma.profile.findFirst({ where: { player_share_slug: slug }, select: { id: true } });
      if (!exists) return slug;
    }
    return `joueur-${Date.now().toString(36)}`;
  }

  /** Active/désactive la visibilité publique de la fiche joueur et fournit le
   *  lien de partage (généré à la première activation). */
  async setPlayerVisibility(userId: string, isPublic: boolean) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: userId },
      select: { player_share_slug: true, username: true, full_name: true },
    });
    if (!profile) throw new NotFoundException('Profil introuvable');

    let slug = profile.player_share_slug;
    if (isPublic && !slug) {
      slug = await this.generateUniqueSlug(profile.username || profile.full_name || 'joueur');
    }
    await this.prisma.profile.update({
      where: { id: userId },
      data: { player_public: isPublic, ...(slug ? { player_share_slug: slug } : {}) },
    });
    return { is_public: isPublic, slug, path: slug ? `/p/${slug}` : null };
  }

  /** Carte publique (lue via le slug de partage) — uniquement si publique. */
  async getPublicPlayerCard(slug: string) {
    const profile = await this.prisma.profile.findFirst({
      where: { player_share_slug: slug, player_public: true },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Carte de joueur introuvable ou privée');
    return this.getPlayerCard(profile.id);
  }

  async updateMe(user: UserPayload, dto: UpdateUserDto) {
    if (dto.username) {
      const existing = await this.prisma.profile.findFirst({
        where: { username: dto.username, id: { not: user.id } },
      });
      if (existing) throw new ConflictException('Ce nom d\'utilisateur est déjà pris');
    }

    const profile = await this.prisma.profile.update({
      where: { id: user.id },
      data: {
        ...dto,
        updated_at: new Date(),
      },
    });
    if (dto.position) await this.recordActivity(user, 'PLAYER_PROFILE_COMPLETED', 'leagues');
    return profile;
  }

  private async recordActivity(
    user: UserPayload,
    type: 'LOGIN' | 'PLAYER_PROFILE_COMPLETED',
    mode?: 'leagues' | 'reservation',
  ) {
    try {
      await this.analytics.track(user, { type, mode });
    } catch {
      // La télémétrie ne doit jamais empêcher un utilisateur de se connecter
      // ou d'enregistrer son profil.
    }
  }

  // Recherche d'un compte d'authentification par e-mail. On lit directement la
  // table `auth.users` (même base Postgres) plutôt que de scanner l'API admin
  // `listUsers` : c'est déterministe, rapide, et ça ne dépend pas de l'API Auth
  // pour cette étape de lecture.
  private async findAuthUserIdByEmail(email: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM auth.users WHERE lower(email) = ${email} LIMIT 1
    `;
    return rows[0]?.id ?? null;
  }

  async updateRole(id: string, role: AdminRole, actor: UserPayload) {
    const target = await this.prisma.profile.findUnique({
      where: { id },
      select: { id: true, role: true },
    });
    if (!target) throw new NotFoundException('Utilisateur introuvable');

    const targetRole = normalizeProfileRole(target.role);
    if (targetRole === 'SUPER_ADMIN' && role !== 'SUPER_ADMIN') {
      const superAdminCount = await this.prisma.profile.count({
        where: { role: 'SUPER_ADMIN' },
      });
      if (superAdminCount <= 1) {
        throw new ConflictException('Le dernier super administrateur ne peut pas perdre ses droits');
      }
    }

    if (actor.id === id && role !== 'SUPER_ADMIN') {
      throw new ConflictException('Vous ne pouvez pas retirer vos propres droits de super administrateur');
    }

    return this.prisma.profile.update({
      where: { id },
      data: { role, updated_at: new Date() },
      select: {
        id: true,
        full_name: true,
        role: true,
        updated_at: true,
      },
    });
  }

  /**
   * Suppression définitive d'un compte joueur. Les données sportives qui
   * doivent survivre (matchs) restent anonymisées ; les participations,
   * réservations, paiements et données communautaires du compte disparaissent.
   */
  async deleteMe(user: UserPayload) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: user.id },
      select: { id: true, role: true, full_name: true },
    });
    if (!profile) {
      // Reprise d'une suppression interrompue après le nettoyage local :
      // le profil est déjà parti, il ne reste que l'identité Auth à fermer.
      const orphan = await this.supabase.client.auth.admin.getUserById(user.id);
      if (orphan.error || !orphan.data.user) {
        throw new NotFoundException('Compte introuvable');
      }
      await this.deleteAuthUserOrThrow(user.id);
      return { deleted: true };
    }

    // Tout compte peut demander sa suppression. Les responsabilités actives
    // (terrains, ligues, capitanat d'une équipe avec membres) doivent d'abord
    // être transférées — vérifié ci-dessous avec des messages explicites.

    const [terrainCount, organizedLeagueCount, coachedTeams] = await Promise.all([
      this.prisma.terrain.count({ where: { partner_id: user.id } }),
      this.prisma.tournament.count({ where: { organizer_id: user.id } }),
      this.prisma.team.findMany({
        where: { coach_id: user.id },
        select: { id: true, name: true },
      }),
    ]);
    if (terrainCount > 0 || organizedLeagueCount > 0) {
      throw new ConflictException('Transfère d’abord tes terrains ou tes ligues à un autre responsable avant de supprimer ton compte.');
    }

    const coachedTeamIds = coachedTeams.map((team) => team.id);
    if (coachedTeamIds.length > 0) {
      const otherMembers = await this.prisma.teamMember.findFirst({
        where: { team_id: { in: coachedTeamIds }, user_id: { not: user.id } },
        include: { team: { select: { name: true } } },
      });
      if (otherMembers) {
        throw new ConflictException(`Transfère d’abord le capitanat de ${otherMembers.team.name} : cette équipe possède encore des membres.`);
      }
    }

    // Vérifie le service d'identité avant toute mutation locale. Cela évite de
    // supprimer les données applicatives si Supabase Auth est indisponible.
    const authCheck = await this.supabase.client.auth.admin.getUserById(user.id);
    if (authCheck.error || !authCheck.data.user) {
      throw new ServiceUnavailableException('La suppression est temporairement indisponible. Réessaie dans quelques instants.');
    }
    // Le téléphone vit dans Auth (pas dans `profiles`) : on le récupère ici
    // pour l'archive comptable des paiements (voir transaction plus bas).
    const authUser = authCheck.data.user;
    const metadataPhone: unknown = authUser.user_metadata?.phone;
    let payerPhone = authUser.phone ?? (typeof metadataPhone === 'string' ? metadataPhone : null);
    if (!payerPhone && authUser.email) {
      // Repli : les comptes Google/Apple vérifiés par SMS n'ont pas toujours
      // le numéro dans les métadonnées Auth ; le dernier OTP envoyé à cet
      // e-mail porte le numéro vérifié.
      const lastOtp = await this.prisma.phoneOtp.findFirst({
        where: { email: authUser.email },
        orderBy: { created_at: 'desc' },
        select: { phone: true },
      });
      payerPhone = lastOtp?.phone ?? null;
    }

    // Nettoyage local D'ABORD, fermeture Auth ENSUITE. L'ordre inverse
    // (Auth d'abord) échouait pour tout capitaine ou inscrit à une ligue
    // payante : la suppression Auth cascade vers `profiles`, bloquée par
    // les clés étrangères `teams.coach_id` et
    // `league_registration_payments.user_id` (Restrict) — le nettoyage qui
    // détache ces références tournait trop tard (bug A7 constaté le
    // 27/11/2026 : « La fermeture du compte a échoué »).
    // Risque de résurrection maîtrisé : si la fermeture Auth échoue après
    // le nettoyage, `upsertOnLogin` ne peut recréer qu'un profil VIDE —
    // les anciennes données ne reviennent pas — et une nouvelle demande
    // de suppression termine le travail (branche « profil introuvable »
    // en tête de méthode). Les contrôles de responsabilités ci-dessus ont
    // déjà validé que la suppression peut avoir lieu.
    let deletedTeamIds: string[];
    try {
      deletedTeamIds = await this.prisma.$transaction(async (tx) => {
      // La vérification est répétée dans la transaction afin de ne jamais
      // effacer une équipe qu'un autre joueur viendrait de rejoindre.
      const ownedTeams = await tx.team.findMany({
        where: { coach_id: user.id },
        select: { id: true },
      });
      const ownedIds = ownedTeams.map((team) => team.id);
      if (ownedIds.length > 0) {
        const concurrentMember = await tx.teamMember.findFirst({
          where: { team_id: { in: ownedIds }, user_id: { not: user.id } },
          select: { id: true },
        });
        if (concurrentMember) {
          throw new ConflictException('Une de tes équipes a reçu un nouveau membre. Transfère d’abord son capitanat.');
        }
      }

      const teamMatches = ownedIds.length
        ? await tx.match.findMany({
            where: { OR: [{ home_team_id: { in: ownedIds } }, { away_team_id: { in: ownedIds } }] },
            select: { home_team_id: true, away_team_id: true },
          })
        : [];
      const historicalTeamIds = new Set<string>();
      for (const match of teamMatches) {
        if (ownedIds.includes(match.home_team_id)) historicalTeamIds.add(match.home_team_id);
        if (ownedIds.includes(match.away_team_id)) historicalTeamIds.add(match.away_team_id);
      }
      const removableTeamIds = ownedIds.filter((teamId) => !historicalTeamIds.has(teamId));
      const anonymizedTeamIds = ownedIds.filter((teamId) => historicalTeamIds.has(teamId));

      // Un club présent dans l'historique d'un match reste comme trace sportive,
      // mais sans propriétaire, logo, code ou données de l'ancien compte.
      if (anonymizedTeamIds.length > 0) {
        await tx.team.updateMany({
          where: { id: { in: anonymizedTeamIds } },
          data: {
            name: 'Équipe supprimée',
            description: null,
            logo_url: null,
            coach_id: null,
            invitation_code: null,
            status: 'deleted',
          },
        });
      }

      // Historique de réservation CONSERVÉ pour le partenaire (revenus + suivi
      // client). On DÉTACHE le compte (user_id = null) au lieu de supprimer ;
      // le nom du client reste figé dans `client_name`.
      await tx.payment.updateMany({ where: { user_id: user.id }, data: { user_id: null } });
      await tx.reservation.updateMany({ where: { user_id: user.id }, data: { user_id: null } });

      // Archive comptable AVANT suppression : les paiements de ligue sont
      // copiés (transaction, montant, ligue, équipe, payeur) dans
      // `deleted_account_payments`, sans clé étrangère, pour qu'une demande
      // de remboursement reste vérifiable après la suppression du compte.
      const leaguePayments = await tx.leagueRegistrationPayment.findMany({
        where: { user_id: user.id },
        include: {
          tournament: { select: { name: true } },
          team: { select: { name: true } },
        },
      });
      if (leaguePayments.length > 0) {
        await tx.deletedAccountPayment.createMany({
          data: leaguePayments.map((payment) => ({
            transaction_id: payment.transaction_id,
            amount: payment.amount,
            currency: payment.currency,
            status: payment.status,
            payment_method: payment.payment_method,
            league_name: payment.tournament.name,
            team_name: payment.team.name,
            payer_name: profile.full_name,
            payer_phone: payerPhone,
            original_created_at: payment.created_at,
          })),
          skipDuplicates: true,
        });
      }
      await tx.leagueRegistrationPayment.deleteMany({ where: { user_id: user.id } });

      // Les historiques de match sont gardés mais ne pointent plus vers la
      // personne supprimée.
      await tx.matchEvent.updateMany({ where: { player_id: user.id }, data: { player_id: null } });
      await tx.match.updateMany({ where: { referee_id: user.id }, data: { referee_id: null } });

      if (removableTeamIds.length > 0) {
        await tx.team.deleteMany({ where: { id: { in: removableTeamIds } } });
      }

      await tx.supportTicket.updateMany({ where: { user_id: user.id }, data: { user_id: null } });

      await tx.leaguePlayerRegistration.deleteMany({ where: { user_id: user.id } });
      await tx.teamMember.deleteMany({ where: { user_id: user.id } });
      await tx.profile.delete({ where: { id: user.id } });
      return removableTeamIds;
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      // La transaction a été annulée : rien n'a été supprimé, ni localement
      // ni côté Auth. On journalise pour le support et on répond honnêtement.
      this.logger.error(
        `Nettoyage local de suppression échoué pour ${user.id} : ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'La suppression n’a pas abouti. Réessaie dans quelques instants ou contacte le support.',
      );
    }

    // Fermeture Auth en dernier : à ce stade plus aucune clé étrangère ne
    // référence le profil, la cascade ne peut plus être bloquée. En cas
    // d'échec, les données sont déjà parties ; une nouvelle demande de
    // suppression fermera l'identité (branche « profil introuvable »).
    try {
      await this.deleteAuthUserOrThrow(user.id);
    } catch (error) {
      this.logger.error(
        `Fermeture Auth échouée après nettoyage local pour ${user.id} : ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException(
        'Tes données ont été supprimées, mais la fermeture de ton identifiant a échoué. Réessaie la suppression pour la terminer.',
      );
    }

    await this.removeStorageFolder('avatars', user.id);
    await Promise.all(deletedTeamIds.map((teamId) => this.removeStorageFolder('teams', teamId)));
    return { deleted: true };
  }

  /**
   * Ferme le compte Supabase Auth, avec un nouvel essai en cas d'erreur
   * transitoire (5xx / réseau). Appelé après le nettoyage local (voir
   * deleteMe) : à ce stade, plus aucune clé étrangère ne bloque la
   * cascade `auth.users → profiles`.
   */
  private async deleteAuthUserOrThrow(userId: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { error } = await this.supabase.client.auth.admin.deleteUser(userId);
      if (!error) return;
      const status = (error as { status?: number }).status;
      if (attempt === 0 && (!status || status >= 500)) continue;
      throw new ServiceUnavailableException(
        'La fermeture du compte a échoué. Réessaie dans quelques instants.',
      );
    }
  }

  private async removeStorageFolder(bucket: string, folder: string) {
    try {
      const { data, error } = await this.supabase.client.storage.from(bucket).list(folder, { limit: 100 });
      if (error || !data?.length) return;
      await this.supabase.client.storage.from(bucket).remove(data.map((item) => `${folder}/${item.name}`));
    } catch {
      // Le compte est déjà supprimé ; un nettoyage Storage peut être repris sans
      // incidence ultérieure et ne doit pas empêcher le droit à l'effacement.
    }
  }
}

import { Body, Controller, Get, Header, Headers, HttpCode, Param, Patch, Post, Query, Req, RawBodyRequest, StreamableFile, UseGuards } from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { CurrentUser } from '../auth/current-user.decorator';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard';
import { RolesGuard } from '../../common/access/roles.guard';
import { Roles } from '../../common/access/roles.decorator';
import { UserPayload } from '../../common/types/user-payload.type';
import { CreateReservationCheckoutDto } from './dto/create-reservation-checkout.dto';
import { CreateLeagueCheckoutDto } from './dto/create-league-checkout.dto';
import { CheckoutMethodDto, TogglePaymentMethodDto } from './dto/checkout-method.dto';
import { PaymentsService } from './payments.service';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @UseGuards(SupabaseAuthGuard)
  @Post('reservations/checkout')
  checkoutReservation(@Body() dto: CreateReservationCheckoutDto, @CurrentUser() user: UserPayload) {
    return this.payments.checkoutReservation(dto, user);
  }

  // ── Suivi des tentatives de paiement (État de paiement admin) ──
  @UseGuards(SupabaseAuthGuard)
  @Post('intents')
  openIntent(@Body() dto: { mode?: string; amount?: number; payment_method?: string; context?: string }, @CurrentUser() user: UserPayload) {
    return this.payments.openIntent(user, dto);
  }

  @UseGuards(SupabaseAuthGuard)
  @Patch('intents/:id')
  updateIntent(@Param('id') id: string, @Body() dto: { status?: string; amount?: number; payment_method?: string; reference?: string; context?: string }, @CurrentUser() user: UserPayload) {
    return this.payments.updateIntent(id, user, dto);
  }

  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN', 'SUPPORT')
  @Get('intents')
  listIntents(@Query('status') status?: string) {
    return this.payments.listIntents({ status });
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('reservations/:id/checkout')
  checkoutPendingReservation(
    @Param('id') id: string,
    @Body() dto: CheckoutMethodDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.checkoutPendingReservation(id, dto, user);
  }

  // ── Paiement Wave (Checkout API) ──
  /** Crée une session de checkout Wave pour une réservation en attente. */
  @UseGuards(SupabaseAuthGuard)
  @Post('wave/reservations/:id/checkout')
  createWaveReservationCheckout(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return this.payments.createWaveReservationCheckout(id, user);
  }

  /** Crée une session de checkout Wave pour une inscription en ligue. */
  @UseGuards(SupabaseAuthGuard)
  @Post('wave/leagues/:id/checkout')
  createWaveLeagueCheckout(
    @Param('id') id: string,
    @Body() dto: CreateLeagueCheckoutDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.createWaveLeagueCheckout(id, dto, user);
  }

  /** Webhook Wave (PUBLIC). La signature est vérifiée sur le corps BRUT. */
  @Post('wave/webhook')
  waveWebhook(
    @Req() req: RawBodyRequest<FastifyRequest>,
    @Headers('wave-signature') signature?: string,
  ) {
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body ?? {});
    return this.payments.handleWaveWebhook(raw, signature);
  }

  /** État de la config Wave (back-office). */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('wave/status')
  waveStatus() {
    return this.payments.waveStatus();
  }

  /** État d'un intent Wave (l'app sonde la confirmation après paiement). */
  @UseGuards(SupabaseAuthGuard)
  @Get('wave/intents/:id')
  getWaveIntent(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return this.payments.getWaveIntentStatus(id, user);
  }

  // ── Paiement Jèko (Partner API) ──
  /** Crée une demande de paiement Jèko pour une réservation en attente. */
  @UseGuards(SupabaseAuthGuard)
  @Post('jeko/reservations/:id/checkout')
  createJekoReservationCheckout(
    @Param('id') id: string,
    @Body() dto: CheckoutMethodDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.createJekoReservationCheckout(id, dto, user);
  }

  /** Crée une demande de paiement Jèko pour une inscription en ligue. */
  @UseGuards(SupabaseAuthGuard)
  @Post('jeko/leagues/:id/checkout')
  createJekoLeagueCheckout(
    @Param('id') id: string,
    @Body() dto: CreateLeagueCheckoutDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.createJekoLeagueCheckout(id, dto, user);
  }

  /** Webhook Jèko (PUBLIC). La signature est vérifiée sur le corps BRUT. */
  @Post('jeko/webhook')
  jekoWebhook(
    @Req() req: RawBodyRequest<FastifyRequest>,
    @Headers('jeko-signature') signature?: string,
    @Headers('jeko-event') event?: string,
  ) {
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body ?? {});
    return this.payments.handleJekoWebhook(raw, signature, event);
  }

  /** État de la config Jèko (back-office). */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('jeko/status')
  jekoStatus() {
    return this.payments.jekoStatus();
  }

  /** État d'un intent Jèko (l'app sonde la confirmation après paiement). */
  @UseGuards(SupabaseAuthGuard)
  @Get('jeko/intents/:id')
  getJekoIntent(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return this.payments.getJekoIntentStatus(id, user);
  }

  // ── Paiement SasPay (dépannage, checkout hébergé) ──
  /** Crée une session de checkout SasPay pour une réservation en attente. */
  @UseGuards(SupabaseAuthGuard)
  @Post('saspay/reservations/:id/checkout')
  createSasPayReservationCheckout(
    @Param('id') id: string,
    @Body() dto: CheckoutMethodDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.createSasPayReservationCheckout(id, dto, user);
  }

  /** Crée une session de checkout SasPay pour une inscription en ligue. */
  @UseGuards(SupabaseAuthGuard)
  @Post('saspay/leagues/:id/checkout')
  createSasPayLeagueCheckout(
    @Param('id') id: string,
    @Body() dto: CreateLeagueCheckoutDto,
    @CurrentUser() user: UserPayload,
  ) {
    return this.payments.createSasPayLeagueCheckout(id, dto, user);
  }

  /** Ping de validation SasPay (PUBLIC, aucun effet de bord). */
  @Get('saspay/webhook')
  saspayWebhookPing() {
    return { ok: true };
  }

  /** Webhook SasPay (PUBLIC). La signature est vérifiée sur le corps BRUT. */
  @HttpCode(200)
  @Post('saspay/webhook')
  saspayWebhook(
    @Req() req: RawBodyRequest<FastifyRequest>,
    @Headers('x-webhook-signature') signature?: string,
    @Headers('x-webhook-timestamp') timestamp?: string,
    @Headers('x-webhook-event') event?: string,
  ) {
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body ?? {});
    return this.payments.handleSasPayWebhook(raw, signature, timestamp, event);
  }

  /** État de la config SasPay (back-office). */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('saspay/status')
  saspayStatus() {
    return this.payments.saspayStatus();
  }

  /** État d'un intent SasPay (l'app sonde la confirmation après paiement). */
  @UseGuards(SupabaseAuthGuard)
  @Get('saspay/intents/:id')
  getSasPayIntent(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return this.payments.getSasPayIntentStatus(id, user);
  }

  /** Prestataire de paiement actif (app mobile, basculement sans build). */
  @UseGuards(SupabaseAuthGuard)
  @Get('provider')
  activeProvider() {
    return this.payments.activeProvider();
  }

  /** Moyens de paiement ACTIVÉS (app mobile). */
  @UseGuards(SupabaseAuthGuard)
  @Get('methods')
  listMethods() {
    return this.payments.listEnabledMethods();
  }

  /** Tous les moyens + état (back-office). */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Get('methods/all')
  listAllMethods() {
    return this.payments.listAllMethods();
  }

  /** Activer / désactiver un moyen de paiement (back-office). */
  @UseGuards(SupabaseAuthGuard, RolesGuard)
  @Roles('SUPER_ADMIN', 'ADMIN')
  @Patch('methods/:code')
  setMethod(@Param('code') code: string, @Body() dto: TogglePaymentMethodDto) {
    return this.payments.setMethodEnabled(code, dto.enabled);
  }

  @UseGuards(SupabaseAuthGuard)
  @Post('leagues/:id/checkout')
  checkoutLeague(@Param('id') id: string, @Body() dto: CreateLeagueCheckoutDto, @CurrentUser() user: UserPayload) {
    return this.payments.checkoutLeagueRegistration(id, dto, user);
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('leagues/:leagueId/teams/:teamId/receipt.pdf')
  @Header('Content-Type', 'application/pdf')
  @Header('Content-Disposition', 'attachment; filename="gbonhi-foot-recu-ligue.pdf"')
  async leagueReceipt(@Param('leagueId') leagueId: string, @Param('teamId') teamId: string, @CurrentUser() user: UserPayload) {
    return new StreamableFile(await this.payments.createLeagueRegistrationReceipt(leagueId, teamId, user));
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('reservations/:id')
  getReservationPayment(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return this.payments.getReservationPayment(id, user);
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('reservations/:id/receipt.pdf')
  @Header('Content-Type', 'application/pdf')
  @Header('Content-Disposition', 'attachment; filename="gbonhi-foot-recu.pdf"')
  async reservationReceipt(@Param('id') id: string, @CurrentUser() user: UserPayload) {
    return new StreamableFile(await this.payments.createReservationReceipt(id, user));
  }

  @Post('cinetpay/notify')
  notify(@Body() payload: Record<string, unknown>) {
    return this.payments.handleCinetPayNotification(payload);
  }

  @Get('cinetpay/return')
  paymentReturn() {
    return { ok: true, message: 'Paiement en cours de vérification.' };
  }
}

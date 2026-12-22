import { IsEmail, IsString, MinLength } from 'class-validator';

export class CreatePartnerDto {
  /** Nom de l'entité partenaire (entreprise ou exploitant). */
  @IsString()
  @MinLength(2)
  partnerName: string;

  /** E-mail du propriétaire : reçoit l'invitation de connexion. */
  @IsEmail()
  email: string;

  /** Nom complet du propriétaire. */
  @IsString()
  @MinLength(2)
  fullName: string;
}

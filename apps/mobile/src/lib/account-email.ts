/**
 * Comptes créés sans adresse e-mail (décision 28/12 : l'e-mail n'est pas
 * obligatoire) : le backend crée un identifiant technique déterministe
 * dérivé du numéro, `<chiffres>@phone.gbonhifoot.app`. Il ne doit JAMAIS
 * être affiché à l'utilisateur.
 */
export const TECHNICAL_EMAIL_DOMAIN = '@phone.gbonhifoot.app';

export function isTechnicalEmail(email: string | null | undefined): boolean {
  return !!email && email.trim().toLowerCase().endsWith(TECHNICAL_EMAIL_DOMAIN);
}

/** E-mail affichable : chaîne vide pour un identifiant technique. */
export function displayEmail(email: string | null | undefined): string {
  return isTechnicalEmail(email) ? '' : (email ?? '');
}

-- Preuve opérateur des reversements partenaires + rôle FINANCE (28/12/2026).
-- Les reversements existants restent 'verified' (historique non réécrit) ;
-- les nouveaux naissent 'declared' avec preuve obligatoire, puis sont
-- vérifiés par un SUPER_ADMIN/ADMIN différent du déclarant.
ALTER TABLE public.partner_settlements
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'verified',
  ADD COLUMN IF NOT EXISTS operator text,
  ADD COLUMN IF NOT EXISTS beneficiary_account text,
  ADD COLUMN IF NOT EXISTS proof_path text,
  ADD COLUMN IF NOT EXISTS proof_hash text,
  ADD COLUMN IF NOT EXISTS verified_by uuid,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS rejected_reason text;

-- La même transaction opérateur ne peut pas solder deux reversements
-- (un reversement rejeté libère sa référence pour une nouvelle déclaration).
CREATE UNIQUE INDEX IF NOT EXISTS partner_settlements_operator_reference_uidx
  ON public.partner_settlements (operator, reference)
  WHERE reference IS NOT NULL AND status <> 'rejected';

CREATE INDEX IF NOT EXISTS partner_settlements_proof_hash_idx
  ON public.partner_settlements (proof_hash)
  WHERE proof_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS partner_settlements_status_idx
  ON public.partner_settlements (status, created_at DESC);

-- Bucket privé des preuves : aucun accès public, lecture uniquement via le
-- backend (clé service) en URL signée temporaire.
INSERT INTO storage.buckets (id, name, public)
VALUES ('finance-proofs', 'finance-proofs', false)
ON CONFLICT (id) DO NOTHING;

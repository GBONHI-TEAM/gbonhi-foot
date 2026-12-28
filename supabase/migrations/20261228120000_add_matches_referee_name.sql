-- Arbitre de terrain (nom libre inscrit par le contrôleur), distinct du
-- contrôleur désigné (referee_id = compte qui note les faits de match).
ALTER TABLE public.matches ADD COLUMN IF NOT EXISTS referee_name text;

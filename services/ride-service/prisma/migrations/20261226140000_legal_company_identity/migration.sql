-- Identité légale de l'éditeur dans les textes déjà publiés (confidentialité et CGU).
-- Remplace seulement ces passages : le reste des textes, même modifié dans l'admin, est gardé.
UPDATE "legal_documents"
SET "body" = replace(replace(replace("body",
      'SENGA SARL, Beni, RDC', 'AFRISOFT SARL, Beni, RDC'),
      'Afri‑Soft SARL, Boulevard Nyamwisi N°96, Quartier Matonge, Commune Mulekera, Beni, Nord‑Kivu, RDC', 'AFRISOFT SARL, 13, avenue Mbutsi, Quartier Matonge, Commune Mulekera, Beni, Nord-Kivu, RDC'),
      '12 juin 2026', '26 décembre 2026'),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" = 'privacy'
  AND "body" LIKE '%SENGA SARL, Beni, RDC%';

UPDATE "legal_documents"
SET "body" = replace(replace(replace("body",
      'Afrisoft SARL, Beni, RDC', 'AFRISOFT SARL, Beni, RDC'),
      '| Adresse | Kinshasa, RDC |', '| Adresse | AFRISOFT SARL, 13, avenue Mbutsi, Quartier Matonge, Commune Mulekera, Beni, Nord-Kivu, RDC |'),
      '08 Août 2026', '26 décembre 2026'),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" = 'cgu'
  AND "body" LIKE '%| Adresse | Kinshasa, RDC |%';

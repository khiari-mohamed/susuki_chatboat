# 18 client slide cases — exact UI replay

Purpose: replay the client's 18 typed phrases in the chatbot UI and capture the exact displayed answer and raw API response.

## Run rules

- Start a fresh UI chat for each slide.
- Enter and validate the VIN in the UI; do not paste the VIN into chat.
- Send only the `typed_phrase` shown below, preserving its spelling, case, and punctuation.
- Send one initial message per slide. Do not invent follow-up answers; capture any clarification question and options exactly as displayed.
- Record the verified vehicle, exact UI text, raw API response, returned product names, intent, and HTTP status.
- Slide 16 is one client row; send `Swiglas / Moutour` as written.

## Vehicle setup

- CIAZ: VIN `MA3AVC71S00359093`, local vehicle type `AVB415-TYPE2`.
- CELERIO: VIN `MA3KFC42S00397698`, local vehicle type `AVH310-TYPE1`.
- Scope caveat: the earlier model-only replay resolved CELERIO through `ARL415-TYPE1`; the UI's validated VIN sends its explicit `AVH310-TYPE1` type. The UI results below must be interpreted using the validated VIN/type recorded for each case.

## Client cases (verbatim)

| Slide | typed_phrase (send exactly) | expected_part | vehicle | client-reported bot_answer | diagnosis | class |
|---:|---|---|---|---|---|---|
| 1 | `filtre climatiseur` | `FILTRE HABITACLE` | CIAZ | `FILTRE A AIR 65.958 TND, Disponible` | WRONG PART (air filter instead of cabin filter) | A |
| 2 | `cache antibrouillard` | `BEZEL COMP,FRONT FOG LAMP,L (71760M55T30-C48) - CACHE ANTIBROUILLARD G CHROME` | CIAZ | `Asked side, then CACHE RADIATEUR D 28.812 TND, Disponible` | WRONG PART (radiator cover; 'antibrouillard' ignored) | A |
| 3 | `radiateur` | `RADIATEUR` | CIAZ | `Asked type: Chauffage / Core / Heater / Radiator` | OVER-ASKING, English catalog words as choices | C |
| 4 | `traverse` | `TRAVERSE` | CIAZ | `Asked type: Member / Upper / Bord / Bumper / Cross` | OVER-ASKING, English catalog words as choices | C |
| 5 | `porte de coffre` | `MALLE AR` | CIAZ | `Asked position Avant/Arriere (concernant 'coffre'); answer after 'Arriere' not captured` | Head noun reduced to 'coffre'; result unknown | E |
| 6 | `antibrouillard` | `ANTIBROUILLARD (fog lamp)` | CIAZ | `Asked side for 'feu', then FEU AR G, Indisponible` | Probably WRONG PART (rear lamp instead of front fog lamp) | A |
| 7 | `galet tendeur` | `POULIE TENDEUR` | CIAZ | `TENDEUR CHAINE DE DISTRIBUTION, Indisponible` | WRONG PART (timing chain tensioner) | A |
| 8 | `hayon` | `MALLE AR` | CIAZ | `Cannot confirm, redirected (twice)` | SYNONYM GAP (hayon = malle/coffre) | B |
| 9 | `COTE DE CAISSE DR` | `BAS DE CAISSE D` | CELERIO | `Asked side again ('DR' not read as droite), then cannot confirm` | Abbreviation + head noun reduced to 'caisse' | D |
| 10 | `barre stabilisatrice` | `BARRE STABILISATRICE` | CIAZ? | `Asked side Gauche/Droite; answer after 'Droite' not captured (slide marked !!)` | Likely needless side question; result unknown | C |
| 11 | `ciel de toit` | `REVETEMENT DE TOIT` | CELERIO | `TOIT 1160.565 TND, Disponible` | WRONG PART (roof panel instead of headliner) | A |
| 12 | `PLAGE INF` | `TRAVERSE RADIATEUR` | CELERIO | `Je n'ai pas trouve plage en position inferieur; only 'avant' exists` | SYNONYM GAP + position blocks the match | B/D |
| 13 | `TETON RADIATEUR SUP + INF` | `SUPPORT RADIATEUR INF` | CELERIO | `'radiateur en position superieur inferieur' not found` | Compound position + 'teton' not understood | D |
| 14 | `CACHE PLAGE` | `GUIDAGE D'AIR` | CELERIO | `Asked side, then CACHE RADIATEUR G 42.207 TND, Disponible` | WRONG PART | A |
| 15 | `Clignoteur` | `CLIGNOTANT` | CIAZ | `Cannot confirm, redirected` | TYPO not corrected (clignoteur -> clignotant) | B |
| 16 | `Swiglas / Moutour` | `ESSUIE GLACE / MOTEUR` | CIAZ | `Both: cannot confirm, redirected` | DIALECT gap (Tunisian spelling) | B |
| 17 | `lembrayage` | `DISQUE ou PLATEAU EMBRAYAGE (client note: should ask which)` | CIAZ | `Asked side Gauche/Droite` | Wrong clarification (should ask disque or plateau) | C |
| 18 | `barbriz` | `PARE BRISE` | CIAZ | `Asked side, Gauche, then no matching part found` | PHONETIC spelling gap + needless side question | B/C |

## Results

The replay runner writes the exact rendered UI output and raw API reply for each of these 18 cases to `ui-chatbot-18-slides-results-2026-12-15.txt`. The companion `ui-chatbot-18-slides-results-2026-12-15.json` also retains the full API payload and per-case metadata.

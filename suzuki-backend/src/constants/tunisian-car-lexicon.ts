// ═══════════════════════════════════════════════════════════════════
// General Tunisian car vocabulary (Latin and Arabic letters). Used twice:
// printed in the AI prompt, and read by the code to check what the AI
// understood. One line = French meaning(s) of the workshop, then the
// usual ways to say it. Spelling variants are handled by phonetics.ts.
// ═══════════════════════════════════════════════════════════════════

export interface LexiconEntry {
  /** First meaning = the usual one; the others are accepted when the AI prefers them. */
  fr: readonly string[];
  words: readonly string[];
}

const entry = (fr: string, words: string): LexiconEntry => ({
  fr: fr.split('|').map((text) => text.trim()),
  words: words.split(',').map((text) => text.trim()).filter(Boolean),
});

export const PART_LEXICON: readonly LexiconEntry[] = [
  // Body
  entry('pare-brise', 'barbriz, parbriz, parabriz, بربريز, باربريز, برابريز'),
  entry('vitre', 'bellar, ballar, billar, zjej, zjaj, zojej, vitra, vitre, بلار, زجاج, فيترا, فيتر'),
  entry('rétroviseur', 'mreya, mraya, merya, mrayet, retro, retrou, rétroviseur, مراية, مرايا, مرايات, ريترو, ريتروفيزور'),
  entry('capot', 'kabbout, kappout, kapo, kabo, capot, كبوت, كابوت, كابو'),
  entry('coffre', 'sandou9, sandouk, coffre, koufra, malle, mala, صندوق, كوفر, مال'),
  entry('porte', 'beb, bab, bweb, biben, porte, borta, باب, بيبان, أبواب, بورت'),
  entry('poignée de porte', 'yed beb, yed bab, yedd beb, chedd beb, يد باب'),
  entry('poignée', 'poignée, bwanyi, mesk, بوانيي, مسكة, مقبض'),
  entry('serrure', '9fel, 9fol, kfel, 9oufl, serrure, siroura, قفل, سيرور'),
  entry('clé', 'mefteh, mefta7, meftah, clé, مفتاح, كلي'),
  entry('charnière', 'rezza, charnyira, charnière, رزة, شارنيار'),
  entry('aile', 'jne7, jna7, jnah, jenah, zel, zil, aile, جناح, جنح'),
  entry('pare-chocs', 'barchoc, parchoc, barachoc, barchouk, bumper, بارشوك, باراشوك, برشوك, واقي صدمات, صدام'),
  entry('calandre', 'calandra, kalandr, chebka, calandre, كالندر, شبكة'),
  entry('toit', 's9af, sa9f, toit, سقف'),
  entry('pare-boue', 'barbou, parabou, pare-boue'),
  entry('baguette', 'bagita, baguetta, baguette, باقات'),
  entry('logo', 'logo, badge, écusson, لوغو'),
  entry('essuie-glace', 'masse7a, masse7at, massa7a, masa7a, swiglas, siglas, swiglasset, مساحة, مساحات, ماسحة, سويقلاس'),
  entry('balai', 'balai, balet, balyet, بالي'),
  // Lights
  entry('phare|feu|lumière|lampe', 'far, fares, faret, dhaw, dhou, dhawet, fanar, fnar, fanous, fnarat, فار, فارات, ضو, ضوء, أضواء, فنار, فانوس'),
  entry('feu stop|feu arrière', 'stop, stopet, estop, ستوب'),
  entry('clignotant', 'clignoton, klinyo, cligno, klinyotan, clignotant, كلينيوتون, كلينيو, غماز'),
  entry('antibrouillard', 'antibrouillard, antibrouyar, dhbeb, far dhbeb, dhaw dhbeb, أنتيبرويار, ضباب'),
  entry('ampoule', 'lamba, boulba, ambouba, ampoule, anboula, لمبة, أمبول'),
  entry('plafonnier', 'plafonnier, blafoni, بلافوني'),
  // Cabin
  entry('siège', 'korsi, krasi, kersi, siège, كرسي, كراسي'),
  entry('ceinture', '7zem, hzem, 7izem, ceinture, حزام, سانتور'),
  entry('tapis', 'zarbiya, tapi, tapis, زربية, طابي'),
  entry('volant', 'volan, volon, volant, فولون, فولان'),
  entry('tableau de bord', 'tablo bord, tableau bord, tablou, طابلو, تابلو'),
  entry('compteur', 'konter, kontour, compteur, kontor, كونتور, كنتور, عداد'),
  entry('klaxon', 'klakson, zammara, zamour, klaxon, كلاكسون, زمارة'),
  entry('pare-soleil', 'chamsiya, barasoley, pare-soleil, شمسية'),
  entry('poste radio', 'radyo, radio, راديو'),
  entry('haut-parleur', 'baffle, bafl, hobarlor, بافل, مكبر صوت'),
  entry('antenne', 'anten, antan, antenne, انتان, هوائي'),
  entry('lève-vitre', 'leve vitre, levvitra, monte glace, lève-glace'),
  entry('pédale', 'bidal, pidal, bedala, pédale, بيدال, دواسة'),
  // Engine
  entry('moteur', 'motour, moutour, mouter, moteur, موتور, محرك'),
  entry('huile', 'zit, zeyt, zitt, huile, زيت, زيوت'),
  entry('eau', 'ma, me, mee, lma, o, leau, eau, ماء, ما, الما'),
  entry('air', 'hwe, hwa, hawa, hwee, air, هواء, هوا, هوى'),
  entry('carburant', 'essence, isens, lisens, benzine, bansin, mazout, gazoual, naft, gasoil, carburant, إيسانس, ايسونس, بنزين, مازوط, قازوال'),
  entry('pompe', 'bomba, boumba, poumpa, tromba, tronba, pompe, بومبة, بومبا, طرمبة, مضخة'),
  entry('filtre', 'filtr, filter, filtro, filtrou, filtre, فلتر, فيلتر, فيلتغ, مصفاة'),
  entry('radiateur', 'radiatour, radyator, radiatir, radiateur, رادياتور, ردياتور, راديتور'),
  entry('ventilateur', 'marwa7a, mirwa7a, marweha, ventilo, ventilateur, مروحة, فنتيلاتور'),
  entry('thermostat', 'termosta, calorsta, thermostat, ترموستات'),
  entry('durite|tuyau', 'dirita, tiyou, tiyo, ja3ba, durite, دوريت, تيو, جعبة, خرطوم'),
  entry('bouchon|couvercle', 'ghta, ghtaa, ghata, ghtaya, sdeda, saddeda, bouchon, bouchoun, غطاء, غطا, سدادة, بوشون'),
  entry('réservoir', 'khazzen, khazen, rizirvwar, réservoir, خزان, ريزرفوار'),
  entry('batterie', 'batri, batriya, baterya, batterie, بطارية, باتري, باطري'),
  entry('alternateur', 'dinamo, dynamo, alternator, alternateur, دينامو, ألترناتور, الترناتور'),
  entry('démarreur', 'demarour, dimaror, démarreur, ديمارور, دمارور'),
  entry("bougie d'allumage", 'bouji, boujiya, boujiyet, boujia, bougie, chem3a, بوجي, بوجية, بوجيات, شمعة, شمعات'),
  entry("bobine d'allumage", 'bobina, boubina, bobinet, بوبينة, بوبينات, بوبين'),
  entry('injecteur', 'anjektor, injektour, injecteur, أنجكتور, انجيكتور, بخاخ'),
  entry('joint', 'join, jwen, jwan, jouan, joint, جوان, جوانت, جوين'),
  entry('culasse', 'kilas, koulas, culasse, كيلاس, كولاس'),
  entry('piston', 'biston, bistoun, piston, بيستون, بستون'),
  entry('segments', 'segma, segman, سيقمان'),
  entry('soupape', 'soubap, sobab, soupape, سوباب, صمام'),
  entry('bielle', 'byel, biel, bielle, بيال'),
  entry('vilebrequin', 'vilbrikan, vilbrokan, vilebrequin, فيلبروكان'),
  entry('chaîne', 'chena, chaina, senesla, silsla, chaîne, سلسلة, سنسلة, شاين'),
  entry('courroie', 'kourwa, courwa, couroi, courroie, sir, كوروا, كورروا, سير'),
  entry('tendeur', 'tandour, galet tendeur, tendeur, تندور'),
  entry('échappement', 'chakmen, chakman, echkman, chapman, échappement, شكمان, اشكمان, اشابمان'),
  entry('silencieux', 'silansyou, silencieux'),
  entry('catalyseur', 'katalizor, catalyseur, كاتاليزور'),
  // Transmission, brakes, suspension
  entry('embrayage', 'ambriyaj, ambrayaj, debriyaj, embrayage, أمبرياج, امبرياج, دبرياج, كلتش'),
  entry('boîte de vitesse', 'bwat vites, bwata, boite vitesse, boitte a vitesse, علبة سرعة, بواط فيتاس'),
  entry('cardan', 'kardan, kordan, cardan, كردان, كاردان'),
  entry('roulement', 'rolma, roulma, rouleman, rolman, roulmon, roulement, رولمان, رولما, رولمة'),
  entry('moyeu', 'mwayou, moyou, moyeu, مويو'),
  entry('roue', '3ajla, 3ajlet, 3jal, 3jel, roue, عجلة, عجلات, عجال'),
  entry('jante', 'janta, jenta, jonta, jantet, jante, جنط, جانط, جنوط'),
  entry('pneu', 'bnou, pnouwet, pneu, بنو, بنوات'),
  entry('enjoliveur', 'tabsi roue, tabsi 3ajla, onjolivor, enjoliveur, أنجوليفور'),
  entry('cric', 'krik, kric, cric, عفريتة, كريك'),
  entry('frein', 'fran, frena, franet, frin, frein, فران, فرانات, فرامل, فرين'),
  entry('frein à main', 'fran yed, frein yed, fran lyed, fran main, فران يد'),
  entry('plaquettes de frein', 'plaket, plakat, plakit, blaket, plaquette, بلاكات, بلاكيت, بلاكة'),
  entry('disque', 'disk, diskou, diskouet, disque, ديسك, ديسكات, ديسكو'),
  entry('tambour', 'tombour, tanbour, tambour, طنبور, تمبور'),
  entry('étrier', 'itriyi, etriye, étrier, إتريي'),
  entry('amortisseur', 'amorto, amortisor, zamortisor, mortisor, damper, amortisseur, أمورتيسور, امورتيسور, مورتيسور, مساعد'),
  entry('ressort', 'risour, ressor, ressort, رسور, ريسور, نابض'),
  entry('rotule', 'rotil, rotila, rotule, روتيل, روتيلة'),
  entry('triangle', 'triangl, tryangl, triangle, تريانقل, مثلث'),
  entry('silentbloc', 'silanblok, silentbloc, سيلان بلوك'),
  entry('crémaillère', 'krimayer, kremayira, crémaillère, كريمايير'),
  entry('cache', 'kach, cach, cache, كاش'),
  entry('plateau', 'plato, blato, plateau, بلاتو'),
  entry('jauge', 'jouj, joja, jauge, جوج'),
  entry('support', 'sibor, soubour, siporet, support, سيبور'),
  // Electricity, air conditioning, small parts
  entry('climatisation', 'klima, clim, climatiseur, konditsyonour, kondisyoner, climatisation, كليما, كليم, مكيف, تكييف'),
  entry('compresseur', 'kompresor, compressour, compresseur, كومبريسور, كمبرسور'),
  entry('condenseur', 'kondansor, condenseur, كوندونسور'),
  entry('chauffage', 'chofaj, chouffage, chauffage, شوفاج'),
  entry('capteur', 'kaptor, kaptour, capteur, كابتور, حساس'),
  entry('calculateur', 'kalkilator, calculateur, كالكيلاتور'),
  entry('neiman', 'neyman, naymen, contact neiman, نيمان'),
  entry('fusible', 'fizibl, fousible, fusible, فيزيبل, فيوز'),
  entry('relais', 'rolay, relais, رولي'),
  entry('câble', 'kabl, kabel, câble, silk, سلك, كابل'),
  entry('télécommande', 'telekomand, télécommande, تيليكوموند'),
  entry('agrafe', 'agraf, grafa, agrafet, agrafe, أقراف'),
  entry('vis', 'borghi, bourghi, visset, برغي'),
  entry('boulon', 'bouloun, boulouna, boulonet, boulon, بولون'),
  entry('écrou', 'sammoula, samoula, ikrou, écrou, صمولة, صامولة'),
];

/** Words of a request that name no part: asking, price, stock, breakdown, politeness, the car itself. */
export const FILLER_WORDS: readonly string[] = `
el, il, l, la, le, les, lel, ll, ez, ed, un, une, des, du, de, d, a, à, au, aux, et, en, w, wa, ou, fi, fel, fil, f, 3la, 3al, 3ala, ala, men, mel, min, mn, m3a, bel, bil, b, mta3, mtaa, mte3, mt3, ta3, mta, mta3i, mte3i, mta3ha, mta3ou, elli, illi, li, ken, ama, zeda, bark, barka, barcha, chwaya, kamel, ness,
hat, het, hét, hatli, hetli, asma3, asma3ni, esma3ni, n7eb, nheb, n7ib, nhib, nhabba, n7abb, 7abbit, habbit, 7ajti, hajti, 7achti, 7ajet, lazemni, lezemni, lezmni, yelzemni, yelzmni, yilzemni, lezem, lazem, nlawej, nlawwej, nlawej, nfarkes, nchri, nechri, nachri, nbaddel, nbadel, nbaddal, nrakkeb, nejem, najem, njem, nal9a, nel9a, nil9a, nal9ah, nel9ah, tal9a, na3mel, a3tini, a3tiw, a3tiwni, jibli, choufli, chouf, wri, warini, 9olli, 9oli, 9ouli,
3andi, 3andek, 3andkom, 3andkoum, andkom, andi, 3andou, 3andha, famma, fama, femma, fammech, mawjoud, mawjouda, mawjoudin, mawjoudet, mawjoude, dispo, disponible, disponibl, stock, yetwajed, t7ebou,
9adeh, 9adech, 9adach, 9addech, 9addeh, b9adeh, b9adech, ba9adeh, ba9adech, bi9adech, gaddech, kaddech, qadech, soum, souma, soumha, soumou, taman, thaman, themen, ethmen, prix, pri, combien, flous, gheli, rkhis, ch7al, bch7al, tarif, dinar,
hedha, hedhi, hadha, hadhi, heka, hedhika, hak, hedhom, howa, houwa, heya, hiya, houma, wa7ed, wa7da, wahed, wahda, wehed, wehda, we7ed, we7da, zouz, zoz, ethnin, jouz, jdid, jdida, jdod, jded, 9dim, 9dima, neuf, neuve,
mkasser, mkassra, mkasra, meksour, meksoura, maksour, maksoura, tkasser, tkassret, tkassrit, tkaser, tkasret, kasser, kassart, fesed, fesda, fased, fsed, tefsed, khasser, khasra, khsser, khreb, kherba, te3eb, ta3ben, ta3bena, mayekhdmch, yekhdem, tekhdem, te7re9, ma7rou9, ma7rou9a, tayeb, taye7, ta7, dha3, dhay3a, msaker, mfasskha, mfasekh, cassé, cassée, abimé, usé,
karhba, karhebti, karhabti, karhbti, karehba, karhebt, kar7ba, lkarhba, tonobil, tomobil, voiture, auto, siyara, suzuki, model, modèle, piece, pièce, pièces, biesa, pyesa, biyes, 9ot3a, kot3a, 9ta3, original, origine, orijin, adaptable, taiwan, ta9lid,
ya, khouya, khoya, khou, 5ouya, sa7bi, sahbi, m3allem, maallem, sidi, si, madame, monsieur, brabbi, brabi, barabbi, rabbi, yar7mek, y3aychek, 3aychek, 3aychik, y3aychik, aychek, i3aychek, 3aslema, aslema, salem, salam, salut, slt, bonjour, bjr, bonsoir, cv, cava, labes, sbe7, khir, msé, merci, svp, stp, please, behi, bahi, ok, oui, ey, lahi, inchallah, nchallah, 7amdoullah, chokran, chokren,
chnowa, chneya, chnouwa, chkoun, kifech, kifeh, win, winou, wa9tech, tawa, taw, lyoum, lyouma, ghodwa, zarbiyan, fissa3, je, veux, cherche, voudrais, besoin, avez, vous, pour, avec, mon, mes, ce, cette, est, il y a, que, quel, quelle, c, ça, ca, j, ai, moi, chez, combien, jiha, jihet, jnab, janb, coté, côté, cote, partie,
هات, هاتلي, اسمع, اسمعني, نحب, نحبو, نلوج, نلوجو, حاجتي, لازمني, يلزمني, لازم, نشري, نبدل, عندي, عندكم, عندك, فما, فمة, فمه, ثمة, موجود, موجودة, موجودين, قداش, قداه, بقداش, بقداه, بقدّاش, سوم, سومها, سومو, ثمن, السعر, بكم, متاع, متاعي, متع, تاع, هذا, هذي, هاذا, هاذي, هذاكا, اللي, الي, و, في, على, ع, من, مع, ل, ال, ب, كرهبة, كرهبتي, الكرهبة, سيارة, سيارتي, واحد, واحدة, زوز, جديد, جديدة, قديم, مكسر, مكسرة, مكسور, مكسورة, تكسر, تكسرت, تكسرلي, خاسر, خاسرة, فاسد, فاسدة, يا, خويا, صاحبي, بربي, ربي, يعيشك, عيشك, سلام, السلام, عليكم, عسلامة, مرحبا, صباح, الخير, شكرا, باهي, سوزوكي, أصلي, قطعة, قطع, غيار, جهة, شنوة, وين, كان, زادة
`.split(',').map((word) => word.trim()).filter(Boolean);

/** Meanings, given by the AI, that name no part either. */
export const FILLER_MEANINGS: readonly string[] = `
je, j, veux, vouloir, voudrais, veut, souhaite, cherche, chercher, besoin, faut, falloir, acheter, achat, changer, remplacer, trouver, trouve, avoir, avez, ai, as, a, y, il, elle, ils, on, vous, nous, me, moi, donner, donnez, montrer, voir, dire, monter,
est, sont, être, existe, exister, disponible, disponibles, disponibilité, stock, prix, coût, coute, coûte, combien, tarif, cher, argent, dinar,
de, du, des, d, l, le, la, les, un, une, deux, seul, seule, ce, cet, cette, ces, celui, celle, qui, que, quoi, quel, quelle, où, quand, comment, pour, avec, sans, sur, dans, chez, et, ou, mon, ma, mes, votre, appartenant, appartient, possession, possessif, préposition, article, aussi, seulement, tout, bien, très, beaucoup, peu,
cassé, cassée, casser, brisé, brisée, abîmé, abîmée, endommagé, endommagée, usé, usée, panne, défectueux, défectueuse, fonctionne, fonctionner, marche, marcher, pas, ne, plus, brûlé, brûlée, tombé, tombée, perdu, perdue, neuf, neuve, nouveau, nouvelle, ancien, ancienne, vieux, original, originale, origine, adaptable, occasion,
voiture, véhicule, auto, automobile, suzuki, marque, modèle, pièce, pièces, rechange, article,
bonjour, bonsoir, salut, salutation, merci, svp, stp, plaît, plait, s, te, mon frère, frère, ami, monsieur, madame, patron, bon, bonne, ok, oui, dieu, question, interrogation, demande, demander, politesse, côté, coté, partie
`.split(',').map((word) => word.trim()).filter(Boolean);

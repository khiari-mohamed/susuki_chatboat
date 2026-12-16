import { describe, expect, it } from '@jest/globals';
import { ClarificationService } from './clarification.service';

const p = (designation2: string) => ({ reference: designation2, designation2, designation: '' });
const service = new ClarificationService();

describe('ClarificationService: positions come from the candidates', () => {
  it('anomaly 1: a generic "pare choc" asks front/rear instead of returning the rear bumper', () => {
    const need = service.checkNeeded([p('PARE CHOC AV'), p('PARE CHOC AR')], 'pare choc');
    expect(need).toEqual({ needed: true, dimension: 'position', variants: ['avant', 'arrière'] });
  });


  it('does not ask again once the position is typed', () => {
    expect(service.checkNeeded([p('PARE CHOC AV'), p('PARE CHOC AR')], 'pare choc avant')).toEqual({ needed: false });
  });

  it('hood: a single candidate generates no position question', () => {
    expect(service.checkNeeded([p('CAPOT')], 'capot')).toEqual({ needed: false });
  });

  it('hood hinge: asks only left/right', () => {
    const need = service.checkNeeded([p('CHARNIERE CAPOT G'), p('CHARNIERE CAPOT D')], 'charniere capot');
    expect(need).toEqual({ needed: true, dimension: 'side', variants: ['gauche', 'droite'] });
  });

  it('asks all existing positions when the part has side variants and an axis variant', () => {
    const need = service.checkNeeded(
      [p('ANTI BROUILLARD G'), p('ANTI BROUILLARD D'), p('ANTI BROUILLARD AR')],
      'antibrouillard',
    );

    expect(need).toMatchObject({ needed: true, dimension: 'position' });
    if (!need.needed) throw new Error('Expected a mixed-position clarification');
    expect([...need.variants].sort()).toEqual(['arrière', 'droite', 'gauche'].sort());

    for (const answer of need.variants) {
      expect(service.isAnswer(answer, {
        originalQuery: 'antibrouillard',
        dimension: need.dimension,
        products: [p('ANTI BROUILLARD G'), p('ANTI BROUILLARD D'), p('ANTI BROUILLARD AR')],
        timestamp: Date.now(),
      })).toBe(true);
    }
  });

  it('does not expose English OEM words as type variants', () => {
    const candidates = [
      { reference: 'A', designation2: '', designation: 'RADIATOR CORE' },
      { reference: 'B', designation2: '', designation: 'RADIATOR HEATER' },
    ];
    expect(service.checkNeeded(candidates, 'radiateur')).toEqual({ needed: false });
  });

  it('uses only French designation words when the search description also contains English', () => {
    const candidates = [
      {
        reference: 'A',
        designation2: 'RADIATEUR',
        designation: 'RADIATOR ASSY',
        searchDescription: 'RADIATEUR ; RADIATOR ASSY',
      },
      {
        reference: 'B',
        designation2: 'RADIATEUR',
        designation: 'RADIATOR CORE',
        searchDescription: 'RADIATEUR ; RADIATOR CORE',
      },
      {
        reference: 'C',
        designation2: 'RADIATEUR',
        designation: 'RADIATOR HEATER',
        searchDescription: 'RADIATEUR ; RADIATOR HEATER',
      },
    ];
    expect(service.checkNeeded(candidates, 'radiateur')).toEqual({ needed: false });
  });

  it('compares distinguishing words only across candidates with French names', () => {
    const candidates = [
      {
        reference: 'A',
        designation2: 'FILTRE HABITACLE MINI',
        designation: 'CABIN FILTER MINI',
        searchDescription: 'FILTRE HABITACLE MINI',
      },
      {
        reference: 'B',
        designation2: '',
        designation: 'FILTER AIR CORE',
        searchDescription: 'FILTER AIR CORE',
      },
    ];
    expect(service.checkNeeded(candidates, 'filtre')).toEqual({ needed: false });
  });

  it('asks which kind of part before its side for a bare multi-part query', () => {
    const candidates = [
      p('TRAVERSE AV'),
      p('TRAVERSE RADIATEUR'),
      p('TRAVERSE DE CAISSE'),
      p('TRAVERSE TABLEAU DE BORD G'),
      p('TRAVERSE TABLEAU DE BORD D'),
    ];
    expect(service.checkNeeded(candidates, 'traverse')).toEqual({
      needed: true,
      dimension: 'type',
      variants: ['tableau bord', 'caisse', 'radiateur'],
    });
  });

  it('asks the type for a multi-word query when none of the candidates is the bare part', () => {
    const candidates = [
      p('BALAI ESSUIE GLACE'),
      p('BRAS ESSUIE GLACE'),
      p('MOTEUR ESSUIE GLACE'),
    ];
    expect(service.checkNeeded(candidates, 'essuie-glace')).toEqual({
      needed: true,
      dimension: 'type',
      variants: ['balai', 'bras', 'moteur'],
    });
  });

  it('does not ask for a type when no candidate matches the requested stabilizer part', () => {
    const candidates = [
      p('BIELLETTE SUSPENSION'),
      p('SILENBLOC BRAS STABILISATRICE'),
    ];

    expect(service.checkNeeded(candidates, 'barre stabilisatrice')).toEqual({ needed: false });
  });

  it('does not ask the type when a multi-word query has a matching bare part', () => {
    const candidates = [
      p('FILTRE A AIR'),
      p('FILTRE HABITACLE'),
      p('FILTRE CLIMATISATION'),
    ];
    expect(service.checkNeeded(candidates, 'filtre a air')).toEqual({ needed: false });
  });

  it('offers primary clutch types first and ignores the split spelling DEMBRAYAGE', () => {
    const candidates = [
      p('DURITE HUILE EMBRAYAGES'),
      p('CAPTEUR DEMBRAYAGE'),
      p('RECEPTEUR EMBRAYAGE'),
      p('DISQUE EMBRAYAGE'),
      p('PLATEAU EMBRAYAGE'),
      p('KIT EMBRAYAGE'),
      p('BUTEE EMBRAYAGE'),
      p('CABLE EMBRAYAGE'),
    ];

    expect(service.checkNeeded(candidates, 'embrayage')).toEqual({
      needed: true,
      dimension: 'type',
      variants: ['disque', 'plateau', 'kit', 'butée', 'câble'],
    });
  });

  it('does not offer DEMBRAYAGE as a separate type for EMBRAYAGE', () => {
    const candidates = [
      p('CAPTEUR DEMBRAYAGE'),
      p('DURITE HUILE EMBRAYAGE'),
      p('RECEPTEUR EMBRAYAGE'),
    ];
    const need = service.checkNeeded(candidates, 'embrayage');

    expect(need).toMatchObject({ needed: true, dimension: 'type' });
    if (!need.needed) throw new Error('Expected a type clarification');
    expect(need.variants).not.toContain('dembrayage');
  });

  it('shows the French catalog-derived choices in a type clarification', () => {
    const question = service.buildQuestion('essuie-glace', ['balai', 'bras balai', 'buse eau', 'moteur'], 'type');

    expect(question).toContain('préciser le type :');
    expect(question).toContain('• Balai');
    expect(question).toContain('• Bras balai');
    expect(question).toContain('• Buse eau');
    expect(question).toContain('• Moteur');
  });

  it('retains the available choices in pending clarification state', () => {
    const pendingService = new ClarificationService();
    const products = [
      p('BALAI ESSUIE GLACE'),
      p('BRAS BALAI ESSUIE GLACE'),
      p('BUSE EAU ESSUIE GLACE'),
      p('MOTEUR ESSUIE GLACE'),
    ];
    pendingService.setPending('session', 'essuie-glace', 'type', products, undefined, ['balai', 'bras balai', 'buse eau', 'moteur']);

    const pending = pendingService.getPending('session');
    expect(pending?.variants).toEqual(['balai', 'bras balai', 'buse eau', 'moteur']);
    expect(pending && pendingService.isAnswer('moteur', pending)).toBe(true);
    expect(pendingService.applyTypeAnswer(products, 'moteur').map((product) => product.designation2))
      .toEqual(['MOTEUR ESSUIE GLACE']);
  });

  it('removes adjacent duplicate words from the clarification header', () => {
    expect(service.buildQuestion('support radiateur radiateur', ['droite'], 'side'))
      .toContain('concernant support radiateur.');
  });

  it('includes choices only from the provided French catalog variant list', () => {
    const question = service.buildQuestion('radiateur', ['chauffage', 'radiateur'], 'type');

    expect(question).toContain('Afin d\'identifier précisément la pièce compatible, merci de préciser le type :');
    expect(question).toContain('• Chauffage');
    expect(question).toContain('• Radiateur');
    expect(question).toContain('Dès confirmation, je pourrai vous communiquer la référence et le prix.');
  });

  it('recognizes an affirmative answer to an unknown-word confirmation', () => {
    const context = {
      originalQuery: 'hayon',
      dimension: 'type' as const,
      products: [],
      timestamp: Date.now(),
      confirmationWord: 'hayon',
      confirmationCanonical: 'malle',
    };
    expect(service.isAnswer('oui', context)).toBe(true);
  });

  it('does not accept a position as the answer to a type or side question', () => {
    const typeContext = {
      originalQuery: 'embrayage',
      dimension: 'type' as const,
      products: [p('DISQUE EMBRAYAGE'), p('PLATEAU EMBRAYAGE')],
      timestamp: Date.now(),
    };
    const sideContext = {
      originalQuery: 'clignotant',
      dimension: 'side' as const,
      products: [p('CLIGNOTANT G'), p('CLIGNOTANT D')],
      timestamp: Date.now(),
    };

    expect(service.isAnswer('avant', typeContext)).toBe(false);
    expect(service.isAnswer('avant disque', typeContext)).toBe(false);
    expect(service.isAnswer('disque', typeContext)).toBe(true);
    expect(service.isAnswer('avant', sideContext)).toBe(false);
    expect(service.isAnswer('gauche', sideContext)).toBe(true);
  });
});
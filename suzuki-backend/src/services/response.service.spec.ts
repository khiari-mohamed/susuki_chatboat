import { describe, expect, it } from '@jest/globals';
import { ResponseService } from './response.service';

describe('ResponseService.buildDiagnosticRedirectResponse', () => {
  it('gives the phones and no unconfirmed promise', () => {
    const text = new ResponseService().buildDiagnosticRedirectResponse();
    expect(text).toContain('70 603 518');
    expect(text).not.toMatch(/7j|sur place/i);
  });
});

describe('ResponseService.selectPrimaryProduct', () => {
  const service = new ResponseService();

  it('keeps the most relevant part even when a less relevant alternative is available', () => {
    const requested = {
      reference: 'REQUESTED',
      score: 200,
      stock: { stockConsolide: 1 },
    };
    const alternative = {
      reference: 'ALTERNATIVE',
      score: 100,
      stock: { stockConsolide: 5 },
    };

    expect(service.selectPrimaryProduct([alternative, requested])).toBe(requested);
  });

  it('uses availability only to break a relevance tie', () => {
    const unavailable = {
      reference: 'UNAVAILABLE',
      score: 100,
      stock: { stockConsolide: 1 },
    };
    const available = {
      reference: 'AVAILABLE',
      score: 100,
      stock: { stockConsolide: 2 },
    };

    expect(service.selectPrimaryProduct([unavailable, available])).toBe(available);
  });
});

describe('ResponseService.buildNoExactMatchResponse', () => {
  it('removes adjacent duplicate words from the requested part label', () => {
    const response = new ResponseService().buildNoExactMatchResponse({
      applied: true,
      requestedPart: 'support radiateur radiateur',
      requestedPositions: { axes: [], sides: [], levels: ['SUP', 'INF'] },
      identityMode: 'strict-head',
      candidatesBefore: 1,
      rejectedByIdentity: 0,
      rejectedByPosition: 1,
      kept: 0,
      availablePositions: ['D'],
      noExactMatch: true,
    }, { marque: 'SUZUKI', modele: 'CELERIO' });

    expect(response).toContain('« support radiateur »');
    expect(response).not.toContain('support radiateur radiateur');
  });
});

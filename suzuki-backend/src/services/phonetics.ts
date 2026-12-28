// ═══════════════════════════════════════════════════════════════════
// How a Tunisian customer writes by ear: sound keys that make "kourroi",
// "كوروا" and "courroie" comparable. Pure functions, no vocabulary.
// ═══════════════════════════════════════════════════════════════════

import { levenshtein } from '../chat/part-constraints';

const ARABIC = /[\u0600-\u06ff]/;
const ARABIC_SOUNDS: Record<string, string> = {
  ا: 'a', أ: 'a', إ: 'i', آ: 'a', ى: 'a', ء: '', ئ: 'i', ؤ: 'u', ب: 'b', پ: 'b', ت: 't', ة: 'a', ث: 't', ج: 'j', ح: 'h',
  خ: 'k', د: 'd', ذ: 'd', ر: 'r', ز: 's', س: 's', ش: 'C', ص: 's', ض: 'd', ط: 't', ظ: 'd', ع: '', غ: 'g', ف: 'f', ڤ: 'f',
  ق: 'k', ڨ: 'g', ك: 'k', ل: 'l', م: 'm', ن: 'n', ه: 'h', و: 'u', ي: 'i',
};

export function isArabic(text: string): boolean {
  return ARABIC.test(text);
}

/** Words of a message, in order: letters and digits of any alphabet. */
export function wordsOf(text: string): string[] {
  return text
    .normalize('NFC')
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** "phare" and "far", "eau" and "o", "culasse" and "koulas" get the same or a very close key. */
export function soundKey(word: string): string {
  let text = word.toLowerCase();
  if (isArabic(text)) {
    text = [...text.replace(/[\u064b-\u0652\u0640]/g, '')].map((letter) => ARABIC_SOUNDS[letter] ?? '').join('');
    return text.replace(/(.)\1+/g, '$1');
  }
  text = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  const silentEnd = !/es?$/.test(text);
  text = text
    .replace(/(?<=..)es?$/, '')
    .replace(/^h(?=[aeiouy])/, '')
    .replace(/2/g, '').replace(/3/g, '').replace(/5/g, 'k').replace(/6/g, 't').replace(/7/g, 'h').replace(/[48]/g, 'g').replace(/9/g, 'k')
    .replace(/ph/g, 'f').replace(/tch|ch|sh/g, 'C').replace(/kh/g, 'k').replace(/gh/g, 'g').replace(/dh/g, 'd').replace(/th/g, 't')
    .replace(/qu|q/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/ck|c/g, 'k').replace(/g(?=[eiy])/g, 'j').replace(/x/g, 'ks')
    .replace(/eau|au/g, 'o').replace(/oi|oy/g, 'ua').replace(/ou|w/g, 'u').replace(/eu/g, 'u')
    .replace(/(?:ain|ein|aim)(?![aeiouy])/g, 'in').replace(/e[nm](?=[^aeiouynm]|$)/g, 'an').replace(/m(?=b|p)/g, 'n')
    .replace(/ai|ei|e|y/g, 'i').replace(/o/g, 'u')
    .replace(/z/g, 's').replace(/v/g, 'f').replace(/p/g, 'b')
    .replace(/(.)\1+/g, '$1');
  return silentEnd && text.length > 3 ? text.replace(/[tds]+$/, '') : text;
}

const consonants = (key: string) => key.replace(/[aiu]/g, '');

/** Glued article ("lbatri", "zamortisseur") and plural ("boujiyet") removed, the word itself first. */
export function spokenForms(word: string): string[] {
  const forms = [word];
  if (isArabic(word)) {
    const bare = word.replace(/^(?:وال|بال|فال|لل|ال|ل)(?=.{2})/, '');
    forms.push(bare, bare.replace(/(?:ات|ين)$/, ''), word.replace(/(?:ات|ين)$/, ''));
  } else {
    const bare = [word.replace(/^(?:el|il|la|le|ll|l)(?=.{2})/, ''), word.replace(/^l(?=.{2})/, ''), word.replace(/^z(?=a.{4})/, '')];
    for (const form of [word, ...bare]) {
      forms.push(form, form.replace(/(?:iyet|yet|ouet|wet|et|at|s)$/, ''));
      // Feminine plural: "3ajla" → "3ajlet".
      if (/.{3}[ea]t$/.test(form)) forms.push(form.replace(/[ea]t$/, 'a'));
    }
  }
  return [...new Set(forms)].filter((form) => form.length >= Math.min(2, word.length));
}

/** Same word by ear. Short keys must be equal: one letter apart, they are other words. */
export function soundsLike(written: string, french: string): boolean {
  const target = soundKey(french);
  if (!target) return false;
  return spokenForms(written).some((form) => {
    const key = soundKey(form);
    if (key === target) return key.length >= 2 || form.length === written.length;
    const shortest = Math.min(key.length, target.length);
    if (shortest < 4) return false;
    // A final consonant that French keeps silent and Tunisian often sounds.
    if (key.replace(/[tds]+$/, '') === target.replace(/[tds]+$/, '')) return true;
    const distance = levenshtein(key, target);
    const sameConsonants = consonants(key) === consonants(target);
    // Four sounds, one apart: only a vowel may differ ("avon", not "kabu" for "kabl").
    if (distance <= 1) return shortest >= 5 || sameConsonants;
    // Arabic letters leave the short vowels out.
    if (isArabic(written)) return sameConsonants && consonants(key).length >= 3;
    return distance === 2 && (shortest >= 7 || (sameConsonants && shortest >= 6));
  });
}

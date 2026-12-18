import { describe, expect, it } from 'vitest';
import {
  type AccountNameProblem,
  accountNameError,
  accountNameProblem,
  isValidAccountName,
  normalizeAccountName,
} from './accountName';

describe('normalizeAccountName', () => {
  it('collapses runs of whitespace (tab, newline, NBSP) and trims the ends', () => {
    expect(normalizeAccountName('  Thandi   Mokoena ')).toBe('Thandi Mokoena');
    expect(normalizeAccountName('\tThandi\n\u00a0Mokoena\u00a0')).toBe('Thandi Mokoena');
  });

  it('composes decomposed characters (NFC) without changing the letters', () => {
    const decomposed = 'Jose\u0301';
    const normalized = normalizeAccountName(decomposed);
    expect(normalized).toBe('Jos\u00e9');
    expect(Array.from(normalized)).toHaveLength(4);
  });

  it('leaves punctuation and letters alone', () => {
    expect(normalizeAccountName("O'Brien, J. Smith-Jones")).toBe("O'Brien, J. Smith-Jones");
  });
});

describe('accountNameProblem', () => {
  const pass = [
    'Thandi Mokoena',
    'Anne-Marie Dlamini',
    'J. Smith',
    "O'Brien",
    'José Nuñez',
    'Acme (Pty) Ltd',
    'AB',
    'A'.repeat(50),
    '2Pac Shakur 7',
    '王𠮷',
    '𝐀𝐁',
  ];
  it.each(pass)('accepts %j', (name) => {
    expect(accountNameProblem(name)).toBeNull();
    expect(isValidAccountName(name)).toBe(true);
    expect(accountNameError(name)).toBeNull();
  });

  const fail: Array<[string, AccountNameProblem]> = [
    ['A', 'too_short'],
    ['', 'too_short'],
    ['A'.repeat(51), 'too_long'],
    ['Smith Jr.', 'edge'],
    ['-Thandi', 'edge'],
    ['Thandi 😀', 'edge'],
    ['Thandi..Mokoena', 'repeated'],
    ['Thandi--Mokoena', 'repeated'],
  ];
  it.each(fail)('refuses %j as %s', (name, problem) => {
    expect(accountNameProblem(name)).toBe(problem);
    expect(isValidAccountName(name)).toBe(false);
  });

  it('counts code points, not UTF-16 units', () => {
    // 50 astral letters (two UTF-16 units each) is still 50 characters.
    expect(accountNameProblem('\u{1D400}'.repeat(50))).toBeNull();
    expect(accountNameProblem('\u{1D400}'.repeat(51))).toBe('too_long');
  });
});

describe('accountNameError copy', () => {
  it('too_short', () => expect(accountNameError('A')).toBe('Enter the name on the account'));
  it('too_long', () => expect(accountNameError('A'.repeat(51))).toBe('Use 50 characters or fewer'));
  it('edge', () => expect(accountNameError('Smith Jr.')).toBe('Start and end with a letter or number'));
  it('repeated', () => expect(accountNameError('Thandi..Mokoena')).toBe('Don’t use two dots or two hyphens in a row'));
});

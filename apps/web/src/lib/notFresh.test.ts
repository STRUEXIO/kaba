import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { isNotFresh } from './freshSession';

describe('isNotFresh', () => {
  it('erkennt SESSION_NOT_FRESH über Code oder Text', () => {
    expect(isNotFresh(new ApiError(403, 'Session is not fresh', { code: 'SESSION_NOT_FRESH', message: 'Session is not fresh' }))).toBe(true);
    expect(isNotFresh(new Error('Session is not fresh'))).toBe(true);
  });
  it('andere Fehler bleiben Fehler', () => {
    expect(isNotFresh(new ApiError(403, 'Verboten', { code: 'FORBIDDEN' }))).toBe(false);
    expect(isNotFresh(null)).toBe(false);
  });
});

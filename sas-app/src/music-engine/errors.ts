/**
 * Music Engine Error System
 * Consistent error handling and messaging for the entire API
 */

export enum ErrorCode {
  // General errors
  NOT_FOUND = 'NOT_FOUND',
  INVALID_INPUT = 'INVALID_INPUT',
  DATABASE_ERROR = 'DATABASE_ERROR',

  // Validation errors
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  CHORD_KEY_MISMATCH = 'CHORD_KEY_MISMATCH',
  CHORD_COUNT_MISMATCH = 'CHORD_COUNT_MISMATCH',
  INVALID_CHORD_FORMAT = 'INVALID_CHORD_FORMAT',

  // Structural errors
  LOOP_NOT_FOUND = 'LOOP_NOT_FOUND',
  SECTION_NOT_FOUND = 'SECTION_NOT_FOUND',
  PARENT_CHILD_MISMATCH = 'PARENT_CHILD_MISMATCH',
  KEY_INHERITANCE_VIOLATION = 'KEY_INHERITANCE_VIOLATION',
  LENGTH_INHERITANCE_VIOLATION = 'LENGTH_INHERITANCE_VIOLATION',

  // Operation errors
  CREATE_FAILED = 'CREATE_FAILED',
  UPDATE_FAILED = 'UPDATE_FAILED',
  DELETE_FAILED = 'DELETE_FAILED',
  DUPLICATE_ID = 'DUPLICATE_ID',
}

export interface ValidationError {
  field: string;
  value: any;
  constraint: string;
  message: string;
}

export class MusicEngineError extends Error {
  code: ErrorCode;
  statusCode: number;
  details?: any;
  validationErrors?: ValidationError[];

  constructor(
    code: ErrorCode,
    message: string,
    statusCode: number = 400,
    details?: any,
    validationErrors?: ValidationError[]
  ) {
    super(message);
    this.name = 'MusicEngineError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.validationErrors = validationErrors;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
        validationErrors: this.validationErrors,
      },
    };
  }
}

// Error factory functions for common cases
export function notFoundError(entityType: string, id: string): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.NOT_FOUND,
    `${entityType} with id '${id}' not found`,
    404,
    { entityType, id }
  );
}

export function validationError(
  message: string,
  validationErrors: ValidationError[]
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.VALIDATION_FAILED,
    message,
    400,
    undefined,
    validationErrors
  );
}

export function chordKeyMismatchError(
  chord: string,
  expectedKey: { tonic: string; mode: string },
  context?: string
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.CHORD_KEY_MISMATCH,
    `Chord '${chord}' does not fit in key ${expectedKey.tonic} ${expectedKey.mode}${
      context ? ` (${context})` : ''
    }`,
    400,
    { chord, expectedKey, context }
  );
}

export function chordCountMismatchError(
  expected: number,
  actual: number,
  bars: number,
  beatsPerBar: number
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.CHORD_COUNT_MISMATCH,
    `Expected ${expected} chords for ${bars} bar(s) of ${beatsPerBar}/4 time (${bars} × ${beatsPerBar} = ${expected} beats), but got ${actual} chords`,
    400,
    { expected, actual, bars, beatsPerBar }
  );
}

export function invalidChordFormatError(chord: string): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.INVALID_CHORD_FORMAT,
    `Invalid chord format '${chord}'. Expected format: 'root:type' (e.g., 'C:maj', 'A:min')`,
    400,
    { chord }
  );
}

export function parentChildMismatchError(
  childType: string,
  childId: string,
  parentType: string,
  parentId: string,
  reason: string
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.PARENT_CHILD_MISMATCH,
    `${childType} '${childId}' cannot be added to ${parentType} '${parentId}': ${reason}`,
    400,
    { childType, childId, parentType, parentId, reason }
  );
}

export function keyInheritanceViolationError(
  childKey: { tonic: string; mode: string },
  parentKey: { tonic: string; mode: string },
  context: string
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.KEY_INHERITANCE_VIOLATION,
    `Key mismatch: ${context} has key ${childKey.tonic} ${childKey.mode} but parent requires ${parentKey.tonic} ${parentKey.mode}`,
    400,
    { childKey, parentKey, context }
  );
}

export function lengthInheritanceViolationError(
  childLength: number,
  expectedLength: number,
  context: string
): MusicEngineError {
  return new MusicEngineError(
    ErrorCode.LENGTH_INHERITANCE_VIOLATION,
    `Length mismatch: ${context} has ${childLength} beats but parent expects ${expectedLength} beats`,
    400,
    { childLength, expectedLength, context }
  );
}

// Result type for operations that can fail
export type Result<T, E = MusicEngineError> =
  | { success: true; data: T }
  | { success: false; error: E };

export function success<T>(data: T): Result<T> {
  return { success: true, data };
}

export function failure<E = MusicEngineError>(error: E): Result<never, E> {
  return { success: false, error };
}
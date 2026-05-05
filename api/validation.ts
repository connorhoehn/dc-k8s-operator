/**
 * Input validation utilities for API routes
 */

export interface ValidationError {
  field: string;
  error: string;
}

export function validatePositiveInt(value: string | undefined, fieldName: string, defaultValue?: number): { valid: boolean; value: number; error?: string } {
  if (value === undefined) {
    if (defaultValue !== undefined) {
      return { valid: true, value: defaultValue };
    }
    return { valid: false, value: 0, error: `Missing required field: ${fieldName}` };
  }

  const parsed = parseInt(value, 10);
  if (isNaN(parsed)) {
    return { valid: false, value: 0, error: `${fieldName} must be a valid integer` };
  }

  if (parsed < 1) {
    return { valid: false, value: 0, error: `${fieldName} must be positive` };
  }

  return { valid: true, value: parsed };
}

export function validateIntRange(value: string | undefined, fieldName: string, min: number, max: number, defaultValue?: number): { valid: boolean; value: number; error?: string } {
  if (value === undefined) {
    if (defaultValue !== undefined) {
      return { valid: true, value: defaultValue };
    }
    return { valid: false, value: 0, error: `Missing required field: ${fieldName}` };
  }

  const parsed = parseInt(value, 10);
  if (isNaN(parsed)) {
    return { valid: false, value: 0, error: `${fieldName} must be a valid integer` };
  }

  if (parsed < min || parsed > max) {
    return { valid: false, value: 0, error: `${fieldName} must be between ${min} and ${max}` };
  }

  return { valid: true, value: parsed };
}

export function validateRequiredFields(obj: Record<string, unknown>, requiredFields: string[]): ValidationError[] {
  const errors: ValidationError[] = [];
  for (const field of requiredFields) {
    if (!(field in obj) || obj[field] === undefined || obj[field] === null) {
      errors.push({ field, error: `Missing required field: ${field}` });
    }
  }
  return errors;
}

export function validateEnum<T extends string>(value: unknown, fieldName: string, allowedValues: readonly T[]): { valid: boolean; value: T | null; error?: string } {
  if (typeof value !== 'string') {
    return { valid: false, value: null, error: `${fieldName} must be a string` };
  }

  if (!allowedValues.includes(value as T)) {
    return { valid: false, value: null, error: `${fieldName} must be one of: ${allowedValues.join(', ')}` };
  }

  return { valid: true, value: value as T };
}

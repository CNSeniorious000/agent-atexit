import type { CancelResult, RegistrationRecord } from "./types.ts";

// Hooks bind by registration_id. Keep stored commands and host metadata out of routine tool results.
export function registrationResult({ id, state }: RegistrationRecord) {
  return { registration_id: id, state };
}

export function cancellationResult({ cancelled, registration }: CancelResult) {
  return { cancelled, state: registration.state };
}

export function listResult(records: RegistrationRecord[], details = false) {
  return { registrations: records.map(record => {
    const summary = registrationResult(record);
    if (!details) return summary;
    const { argv, cwd, key, timeoutMs } = record;
    return { ...summary, argv, ...(cwd === undefined ? {} : { cwd }), ...(key === undefined ? {} : { key }), timeout_ms: timeoutMs };
  }) };
}

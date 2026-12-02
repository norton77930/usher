// `usher status --json` (Hallpass 042 R-559): which providers Usher can use, for a client that
// decides whether to offer Usher before starting it. Offline and quick: it reads Pi's auth file
// and the providers' environment variables through Pi, after the sign-in rule (sign-ins.ts), and
// makes no network call (no model catalogue fetch, no OAuth refresh). The auth file is read only:
// no lock, no file created, and a key stored as a command (`!…`) is neither run nor counted: it is
// a sign-in Usher does not use, so its provider is not usable (cli.ts says why). Provider ids only,
// never a credential value.
import { AuthFileError, authFileReadError, isAuthFileError, type UsherModels } from "./sign-ins.ts";

/** What `usher status --json` prints. `version` changes only with an incompatible shape. */
export interface UsherStatus {
  version: 1;
  /** Every provider that has models, in Pi's order; `usable`: Usher would use a credential for it. */
  providers: { id: string; usable: boolean }[];
}

/** The status from `models`, opened read-only with the start-up availability pass (`openUsherModels({ readOnly: true })`). */
export async function usherStatus({ runtime }: UsherModels): Promise<UsherStatus> {
  // The start-up availability pass is offline (sign-ins.ts) and runs after refused providers
  // are blocked, so its snapshot is the answer.
  const usable = new Set(runtime.getAvailableSnapshot().map((model) => model.provider));
  const providers = runtime
    .getProviders()
    .filter((provider) => runtime.getModels(provider.id).length > 0)
    .map((provider) => ({ id: provider.id, usable: usable.has(provider.id) }));
  await runtime.settleCredentialWrites();
  return { version: 1, providers };
}

/**
 * Why `usher status` printed no status, for `error`, as the line says it after `usher: `. Never the
 * error's own text, which can quote the auth file: an auth file that cannot be read is named with
 * the system's error code (AuthFileReadError), a damaged one gets AuthFileError's fixed text.
 */
export function statusFailure(error: unknown): string {
  const unreadable = authFileReadError(error);
  if (unreadable) return `the status could not be determined: ${unreadable.message}`;
  return isAuthFileError(error) ? new AuthFileError().message : "the status could not be determined";
}

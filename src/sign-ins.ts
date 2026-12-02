// Which sign-ins Usher uses (Hallpass 042 D-042-6), and the model runtime built on that rule.
//
// Allowed: a provider API key (stored in Pi's auth file or in the provider's environment
// variable), and OpenAI's "Sign in with ChatGPT" (Pi's openai-chatgpt flow, stored as an OAuth
// credential of provider `openai`). Every other subscription sign-in is refused: Claude Pro/Max
// (Anthropic forbids it in third-party tools), openai-codex (reuses the Codex CLI's client), and
// any provider's sign-in whose terms for third-party tools have not been checked (xAI among them).
// GitHub Copilot is refused with any credential: its requests present Visual Studio Code. A Claude
// Pro/Max token is refused wherever it comes from: Pi sends any key containing `sk-ant-oat` with
// Claude Code's identity, so such a key stored as an API key or found in an environment variable
// (ANTHROPIC_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or any other) is never used.
//
// The rule is applied where Pi reads credentials: Usher's model runtime gets a credential store
// that hides every refused credential, so Pi never sees, uses or refreshes one, and the providers
// that speak Anthropic's API read an environment that hides a refused token. A provider whose
// stored credential is hidden falls back to its environment variable, as with nothing stored.
// Only the `sk-ant-oat` mark of a value is looked at; nothing here keeps or prints a credential
// value, and refusals name the provider, the kind and at most the variable's name.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ApiKeyAuth,
  ApiKeyCredential,
  AuthContext,
  AuthInteraction,
  AuthOperationOptions,
  AuthResult,
  Credential,
  CredentialInfo,
  CredentialStore,
  LoginOptions,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { surelySamePath } from "./path-rule.ts";
import { usherHome } from "./paths.ts";
import { piAuthStorageModule, piConfigModule, piConfigValueModule, piModelRuntimeModule } from "./pi-internals.ts";

/** The `usher login` name of OpenAI's Sign in with ChatGPT, and the Pi provider it signs in to. */
export const CHATGPT_SIGN_IN = { name: "openai-chatgpt", providerId: "openai" } as const;

/** The option of `usher login` that replaces a stored sign-in Usher does not use. */
export const REPLACE_OPTION = "--replace";

/** The name Usher introduces itself with in a sign-in (OpenAI's agent name hint). */
export const USHER_AGENT_NAME = "Usher";

/**
 * This installation's id (a UUID), which Sign in with ChatGPT sends to OpenAI. Created on first
 * use and kept in Usher's home (`device-id`), whether the sign-in starts from `usher login` or
 * from inside the terminal interface.
 */
export function usherDeviceId(): string {
  const file = path.join(usherHome(), "device-id");
  try {
    const stored = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stored)) return stored;
  } catch {
    // None yet.
  }
  const id = crypto.randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

/** What Sign in with ChatGPT presents when Usher starts it: Usher's name and Usher's device id. */
export const USHER_SIGN_IN_IDENTITY: Readonly<LoginOptions> = { agentName: USHER_AGENT_NAME, getDeviceId: usherDeviceId };

/** Providers Usher uses with no credential at all, and why. */
const REFUSED_PROVIDERS: Readonly<Record<string, string>> = {
  "github-copilot": "GitHub Copilot requests present Visual Studio Code's identity, which Usher does not do",
};

/** Why a provider's subscription (OAuth) sign-in is refused; other providers get the default reason. */
const REFUSED_OAUTH: Readonly<Record<string, string>> = {
  anthropic: "a Claude Pro/Max sign-in, which Anthropic does not allow in third-party tools",
  "openai-codex": `a Codex CLI sign-in (openai-codex); use Sign in with ChatGPT (usher login ${CHATGPT_SIGN_IN.name}; add ${REPLACE_OPTION} when a sign-in Usher does not use is stored for ${CHATGPT_SIGN_IN.providerId}) or an OpenAI API key`,
  xai: "an xAI subscription sign-in, which Usher does not offer (an xAI API key works)",
};

/** Providers whose subscription sign-in Usher uses. */
const ALLOWED_OAUTH: ReadonlySet<string> = new Set([CHATGPT_SIGN_IN.providerId]);

/** What every Claude Pro/Max token contains; Pi sends a key containing it with Claude Code's identity. */
const CLAUDE_SUBSCRIPTION_TOKEN_MARK = "sk-ant-oat";

const CLAUDE_TOKEN_REASON = "which Anthropic does not allow in third-party tools";

/** Environment variables Usher never takes a credential from, with the reason. */
const REFUSED_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_OAUTH_TOKEN: `a Claude Pro/Max token in ANTHROPIC_OAUTH_TOKEN, ${CLAUDE_TOKEN_REASON}`,
};

/**
 * What a refused sign-in of `type` to `providerId` is answered with, as `usher login` words it, or
 * undefined when Usher uses that sign-in (signInRefusal).
 */
export function signInRefusalMessage(providerId: string, type: string): string | undefined {
  const provider = providerRefusal(providerId);
  if (provider) return `Usher does not sign in to ${providerId}: ${provider}.`;
  const refusal = signInRefusal(providerId, type);
  return refusal && `Usher does not use ${refusal}.`;
}

/** Whether `value` is (or holds) a Claude Pro/Max token. Only the mark is looked at. */
export function isClaudeSubscriptionToken(value: string | undefined): boolean {
  return value !== undefined && value.includes(CLAUDE_SUBSCRIPTION_TOKEN_MARK);
}

/**
 * Why Usher does not use a credential of `type` for `providerId`, or undefined when it does. The
 * reason names the provider and the kind of sign-in only.
 */
export function signInRefusal(providerId: string, type: string): string | undefined {
  const provider = REFUSED_PROVIDERS[providerId];
  if (provider) return provider;
  if (type === "api_key") return undefined;
  if (type === "oauth") {
    if (ALLOWED_OAUTH.has(providerId)) return undefined;
    return (
      REFUSED_OAUTH[providerId] ??
      `a ${providerId} subscription sign-in, which Usher does not offer (its terms for third-party tools have not been checked)`
    );
  }
  return `a kind of ${providerId} credential Usher does not know`;
}

/** Why Usher does not use an API key stored as a command (`!…`), and leaves it unresolved. */
export const COMMAND_KEY_REASON = "an API key stored as a command, which Usher does not run";

/**
 * Whether a value as stored is one Pi would take as a command and run to get the key (a value
 * starting with `!`): Pi's own test, isCommandConfigValue (pi-internals.ts piConfigValueModule),
 * the one every check here uses.
 */
export type IsCommand = (value: string) => boolean;

/** A refused key stored as a command, for `providerId`. */
function commandKeyRefusal(providerId: string): RefusedSignIn {
  return { providerId, kind: "command-key", reason: COMMAND_KEY_REASON };
}

/** What a sign-in that would store an API key as a command for `providerId` is refused with. Quotes no value. */
function commandKeyRefusalMessage(providerId: string): string {
  return `Usher does not store a value starting with "!": that is ${COMMAND_KEY_REASON}. Store the key itself, or set ${providerId}'s API key environment variable instead.`;
}

/**
 * Why Usher does not use `credential` for `providerId` once its key is resolved (its kind, or an API
 * key that is a Claude Pro/Max token), or undefined when it does. A resolved key is never tested as
 * a command: Pi's `$!` escape and an environment variable can resolve to a literal starting with
 * `!`, which Pi never runs. Names the provider and kind only.
 */
function resolvedCredentialRefusal(providerId: string, credential: Pick<Credential, "type"> & { key?: unknown }): string | undefined {
  const refusal = signInRefusal(providerId, credential.type);
  if (refusal) return refusal;
  if (credential.type === "api_key" && typeof credential.key === "string" && isClaudeSubscriptionToken(credential.key)) {
    return `a Claude Pro/Max token stored as an API key, ${CLAUDE_TOKEN_REASON}`;
  }
  return undefined;
}

/**
 * Why Usher does not use this `credential` for `providerId`, as stored in the auth file (what Pi
 * would run or resolve): its kind, an API key that is a Claude Pro/Max token, or one stored as a
 * command (`isCommand`); undefined when it does. Not for a resolved key (see
 * resolvedCredentialRefusal). Names the provider and kind only.
 */
export function credentialRefusal(providerId: string, credential: Pick<Credential, "type"> & { key?: unknown }, isCommand: IsCommand): string | undefined {
  const refusal = resolvedCredentialRefusal(providerId, credential);
  if (refusal) return refusal;
  if (isCommandKey(credential, isCommand)) return COMMAND_KEY_REASON;
  return undefined;
}

/** Whether `credential` is an API key stored as a command. */
function isCommandKey(credential: Pick<Credential, "type"> & { key?: unknown }, isCommand: IsCommand): boolean {
  return credential.type === "api_key" && typeof credential.key === "string" && isCommand(credential.key);
}

/** Whether Usher uses `providerId` with any credential at all. */
export function providerRefusal(providerId: string): string | undefined {
  return REFUSED_PROVIDERS[providerId];
}

/**
 * Whether `usher login <providerId>` (an API key sign-in) is one Usher accepts, so that advice to
 * run it, with --replace, would work: a provider of the runtime's that Usher does not refuse
 * outright and that signs in with an API key.
 */
export function acceptsApiKeyLogin(runtime: ModelRuntime, providerId: string): boolean {
  return !providerRefusal(providerId) && runtime.getProvider(providerId)?.auth.apiKey?.login !== undefined;
}

/**
 * The `usher login … --replace` command (in backticks) that replaces the sign-in stored for
 * `providerId`, or undefined when `usher login` would refuse it (acceptsApiKeyLogin; Sign in with
 * ChatGPT is accepted for its provider). `name`: the sign-in's `usher login` name, the provider's
 * unless Sign in with ChatGPT. Every advice to run `--replace` names the command this gives.
 */
export function replaceCommand(runtime: ModelRuntime, providerId: string, name: string = providerId): string | undefined {
  const accepted = name === CHATGPT_SIGN_IN.name ? providerId === CHATGPT_SIGN_IN.providerId : acceptsApiKeyLogin(runtime, providerId);
  return accepted ? `\`usher login ${name} ${REPLACE_OPTION}\`` : undefined;
}

/** A stored credential Usher does not use: its provider and why, never its value. */
export interface RefusedSignIn {
  providerId: string;
  /** `command-key`: an API key stored as a command (COMMAND_KEY_REASON); `stored`: a sign-in or token stored in Pi's auth file that the sign-in rule refuses; `not-allowed`: one found elsewhere (an environment variable, or a key handed in) that the rule refuses. */
  kind: "command-key" | "stored" | "not-allowed";
  /** Why, as a phrase for the user. */
  reason: string;
}

/** A credential store that shows Pi only the credentials Usher uses (see the top of this file). */
export class UsherCredentialStore implements CredentialStore {
  private readonly inner: CredentialStore;
  private readonly isCommand: IsCommand;
  private readonly replaceCommand: (providerId: string, name: string) => string | undefined;
  /** Credentials refused outside the store (an environment variable), by provider and reason. */
  private readonly refusedElsewhere = new Map<string, RefusedSignIn>();
  /** Providers whose refused stored credential a write may replace (`allowReplacing`). */
  private readonly replaceable = new Set<string>();

  /**
   * `isCommand`: Pi's test of a key stored as a command. `replaceCommand`: the command that
   * replaces a provider's refused stored sign-in with the sign-in `name` (its `usher login` name)
   * (the function of that name, over the runtime), or undefined; unset, a refusal to replace names none.
   */
  constructor(inner: CredentialStore, options: { isCommand: IsCommand; replaceCommand?: (providerId: string, name: string) => string | undefined }) {
    this.inner = inner;
    this.isCommand = options.isCommand;
    this.replaceCommand = options.replaceCommand ?? (() => undefined);
  }

  /** `credential` unless Usher does not use it; `stored` when it is as the file holds it, not a read's resolved key. */
  private visible(providerId: string, credential: Credential | undefined, stored: boolean): Credential | undefined {
    const refusal = credential && (stored ? credentialRefusal(providerId, credential, this.isCommand) : resolvedCredentialRefusal(providerId, credential));
    return credential && refusal === undefined ? credential : undefined;
  }

  /**
   * Why the stored `entry` is not used, or undefined; an API key is read (from `reads`, the inner
   * store unless given) to look for the token mark and for a command. A read leaves a command key
   * without a value and notes it (withoutCommandKeys), so that read's note tells it; the key read is
   * resolved, so it is not itself tested as a command.
   */
  private async refusal(entry: CredentialInfo, options?: AuthOperationOptions, reads: CredentialReads = this.inner): Promise<RefusedSignIn | undefined> {
    const { providerId } = entry;
    const byType = signInRefusal(providerId, entry.type);
    if (byType) return { providerId, kind: "stored", reason: byType };
    if (entry.type !== "api_key") return undefined;
    const credential = await reads.read(providerId, options);
    const commandKey = commandKeyRefusal(providerId);
    if (this.refusedElsewhere.has(refusalKey(commandKey))) return commandKey;
    const reason = credential && resolvedCredentialRefusal(providerId, credential);
    return reason ? { providerId, kind: "stored", reason } : undefined;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.visible(providerId, await this.inner.read(providerId, options), false);
  }

  /** Reads answered from one load of the file (the inner store's `snapshot`, when it has one). */
  private async snapshot(options?: AuthOperationOptions): Promise<CredentialReads> {
    return hasSnapshots(this.inner) ? await this.inner.snapshot(options) : this.inner;
  }

  /** The entries Usher uses, from one snapshot (one wait on Pi's lock at most). */
  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const reads = await this.snapshot(options);
    const entries = await reads.list(options);
    const refusals = await Promise.all(entries.map((entry) => this.refusal(entry, options, reads)));
    return entries.filter((_, index) => refusals[index] === undefined);
  }

  /**
   * Let a write replace a refused credential stored for `providerId` (`usher login --replace`).
   * Without it, such a credential belongs to another tool (Pi keeps one per provider) and stays.
   */
  allowReplacing(providerId: string): void {
    this.replaceable.add(providerId);
  }

  /** Why the credential stored for `providerId` is not used, or undefined (none, or one Usher uses); from one snapshot. */
  async storedRefusal(providerId: string, options?: AuthOperationOptions): Promise<string | undefined> {
    const reads = await this.snapshot(options);
    const entry = (await reads.list(options)).find((candidate) => candidate.providerId === providerId);
    return entry ? (await this.refusal(entry, options, reads))?.reason : undefined;
  }

  /**
   * Pi's write path (a login, an OAuth refresh). `fn` sees a refused credential as none, so it is
   * never refreshed; a write of a refused kind is refused; a refused credential is replaced only
   * after `allowReplacing`; and a refused credential left in place is not handed back.
   */
  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    const post = await this.inner.modify(
      providerId,
      async (current) => {
        const next = await fn(this.visible(providerId, current, true));
        if (next && isCommandKey(next, this.isCommand)) throw new Error(commandKeyRefusalMessage(providerId));
        const refusal = next && credentialRefusal(providerId, next, this.isCommand);
        if (refusal) throw new Error(`Usher does not store ${refusal}.`);
        const held = next && current && !this.replaceable.has(providerId) ? credentialRefusal(providerId, current, this.isCommand) : undefined;
        if (held) {
          // The command of the sign-in being made: Sign in with ChatGPT stores an OAuth credential of its provider.
          const chatgpt = next?.type === "oauth" && providerId === CHATGPT_SIGN_IN.providerId;
          const replace = this.replaceCommand(providerId, chatgpt ? CHATGPT_SIGN_IN.name : providerId);
          throw new Error(`Usher does not replace the sign-in stored for ${providerId} (${held}): it belongs to another tool.${replace ? ` To replace it, run ${replace}.` : ""}`);
        }
        return next;
      },
      options,
    );
    return this.visible(providerId, post, true);
  }

  /**
   * Pi's delete (its /logout). A refused credential belongs to another tool and is not removed
   * unless `allowReplacing` was called, as modify does not replace it. Over Pi's auth file the
   * entry is checked and deleted under one hold of Pi's lock (deleteChecked), so a refused entry
   * another tool stores meanwhile is never deleted unchecked. A store with no deleteChecked (one
   * of this process only, or Pi's read-only one, whose modify refuses it) is checked under its lock
   * first, then deleted.
   */
  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    if (this.replaceable.has(providerId)) return this.inner.delete(providerId, options);
    const check = (current: Credential | undefined): void => {
      const held = current && credentialRefusal(providerId, current, this.isCommand);
      if (held) throw new Error(`Usher does not remove the sign-in stored for ${providerId} (${held}): it belongs to another tool.`);
    };
    if (hasCheckedDelete(this.inner)) return this.inner.deleteChecked(providerId, check, options);
    await this.inner.modify(
      providerId,
      async (current) => {
        check(current);
        return undefined;
      },
      options,
    );
    return this.inner.delete(providerId, options);
  }

  /** Record a credential refused outside the store (see `guardedApiKey`), for `refusedSignIns`. */
  noteRefused(refused: RefusedSignIn): void {
    this.refusedElsewhere.set(refusalKey(refused), refused);
  }

  /** Drop a refusal noted earlier, now that the credential it was about is gone. */
  clearRefused(refused: RefusedSignIn): void {
    this.refusedElsewhere.delete(refusalKey(refused));
  }

  /**
   * The credentials Usher does not use, by provider and reason: the stored ones, then the others
   * seen. Each provider with a noted refusal is read again first, so a note a read made (a key
   * stored as a command) ends once that key is replaced or removed. Every read of one call is
   * answered from one load of the file (the inner store's `snapshot`, when it has one), so the call
   * waits on Pi's lock at most once; a call whose `options.signal` aborts stops waiting.
   */
  async refusedSignIns(options?: AuthOperationOptions): Promise<RefusedSignIn[]> {
    const reads = await this.snapshot(options);
    const entries = await reads.list(options);
    const noted = new Set([...this.refusedElsewhere.values()].map((refused) => refused.providerId));
    const [reasons] = await Promise.all([
      Promise.all(entries.map((entry) => this.refusal(entry, options, reads))),
      Promise.all([...noted].map((providerId) => reads.read(providerId, options))),
    ]);
    const stored = reasons.filter((refused): refused is RefusedSignIn => refused !== undefined);
    // A stored key noted by a read (a command) is listed once, as stored.
    const listed = new Set(stored.map(refusalKey));
    return [...stored, ...[...this.refusedElsewhere.values()].filter((refused) => !listed.has(refusalKey(refused)))];
  }
}

/** A store's reads, without its writes. */
type CredentialReads = Pick<CredentialStore, "read" | "list">;

/**
 * Under one hold of Pi's auth-file lock: read the entry stored for `providerId` (as stored, not
 * resolved), run `check` on it, which throws to keep it, then delete it.
 */
type CheckedDelete = (providerId: string, check: (stored: Credential | undefined) => void, options?: AuthOperationOptions) => Promise<void>;

/** A store's writes, without its reads; `deleteChecked` where the store can (a writable auth file). */
type CredentialWrites = Pick<CredentialStore, "modify" | "delete"> & { deleteChecked?: CheckedDelete };

/** A store that can answer several reads from one load of Pi's auth file (`snapshot`). */
interface SnapshotCredentialStore extends CredentialStore {
  /** Reads answered from the file as one load finds it: at most one wait on Pi's lock, then none. */
  snapshot(options?: AuthOperationOptions): Promise<CredentialReads>;
  deleteChecked?: CheckedDelete;
}

function hasSnapshots(store: CredentialStore): store is SnapshotCredentialStore {
  return typeof (store as Partial<SnapshotCredentialStore>).snapshot === "function";
}

/** A store that can check an entry and delete it under one hold of Pi's lock (`deleteChecked`). */
interface CheckedDeleteStore extends CredentialStore {
  deleteChecked: CheckedDelete;
}

function hasCheckedDelete(store: CredentialStore): store is CheckedDeleteStore {
  return typeof (store as Partial<CheckedDeleteStore>).deleteChecked === "function";
}

function refusalKey(refused: RefusedSignIn): string {
  return `${refused.providerId}\n${refused.reason}`;
}

/** Pi's auth file cannot be read (damaged, or a malformed entry). Carries no part of the file. */
export class AuthFileError extends Error {
  constructor() {
    super("Pi's auth file (auth.json in Pi's agent directory) is damaged or cannot be read");
    this.name = "AuthFileError";
  }
}

/** Whether `error` is Pi's report of a damaged auth file; its message may quote the file. */
function isDamagedAuthFile(error: unknown): boolean {
  return error instanceof SyntaxError || (error instanceof Error && /^(Failed to read auth\.json|Invalid auth\.json)/.test(error.message));
}

/** `store` with a damaged-file error replaced by an AuthFileError, so no message quotes the file. */
function withoutFileText(store: SnapshotCredentialStore): SnapshotCredentialStore {
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (isDamagedAuthFile(error)) throw new AuthFileError();
      throw error;
    }
  };
  const guardedReads = (reads: CredentialReads): CredentialReads => ({
    read: (providerId, options) => guard(() => reads.read(providerId, options)),
    list: (options) => guard(() => reads.list(options)),
  });
  return {
    ...guardedReads(store),
    snapshot: async (options) => guardedReads(await guard(() => store.snapshot(options))),
    modify: (providerId, fn, options) => guard(() => store.modify(providerId, fn, options)),
    delete: (providerId, options) => guard(() => store.delete(providerId, options)),
    ...(store.deleteChecked && { deleteChecked: (providerId, check, options) => guard(() => store.deleteChecked!(providerId, check, options)) }),
  };
}

/** Whether `error` or one of its causes is an AuthFileError. */
export function isAuthFileError(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof AuthFileError) return true;
  return false;
}

/**
 * Pi's auth file at `file` cannot be stat'ed or read, for a reason other than there being no such
 * file: `code`, as the system names it (EACCES, EPERM, ...). Never taken for "no Sign-in". The
 * message names the file and the code only, never anything the file holds.
 */
export class AuthFileReadError extends Error {
  readonly file: string;
  readonly code: string;
  constructor(file: string, code: string) {
    super(`Pi's auth file ${file} cannot be read (${code})`);
    this.name = "AuthFileReadError";
    this.file = file;
    this.code = code;
  }
}

/** The AuthFileReadError in `error` or one of its causes, if any. */
export function authFileReadError(error: unknown): AuthFileReadError | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) if (cause instanceof AuthFileReadError) return cause;
  return undefined;
}

/** `error` as an AuthFileReadError when it is the system's error on `file` itself, other than no such file. */
function readErrorOn(file: string, error: unknown): AuthFileReadError | undefined {
  if (error instanceof AuthFileReadError) return error;
  if (!(error instanceof Error)) return undefined;
  const { code, path: target } = error as NodeJS.ErrnoException;
  if (typeof code !== "string" || code === "ENOENT" || typeof target !== "string") return undefined;
  return surelySamePath(target, file) ? new AuthFileReadError(file, code) : undefined;
}

/**
 * Why `file` cannot be opened for reading, or undefined when it can be or does not exist. Pi's
 * read-only store reports a read error only inside a message that may quote the file, so after it
 * fails the file is opened (not read) once to tell a read error from a damaged file.
 */
function openError(file: string): AuthFileReadError | undefined {
  try {
    fs.closeSync(fs.openSync(file, "r"));
    return undefined;
  } catch (error) {
    return readErrorOn(file, error);
  }
}

/**
 * Pi's own auth-file store (Pi does not export it): `AuthStorage`, ModelRuntime's default store,
 * whose reads Usher answers itself (withoutCommandKeys, which notes a refusal with `notes`) from
 * the file as loaded under Pi's lock by Pi's `FileAuthStorageBackend` (the backend AuthStorage
 * writes through). AuthStorage is created at the first write, not before: creating it creates the
 * file (as `{}`) and its directory, so a sign-in refused before it writes, or a run that only
 * reads, leaves a machine without the file as it was (a read of no file takes no lock). A delete
 * goes through that backend itself (deleteChecked), checking the entry under the same hold of the lock.
 * With `readOnly`, Pi's `ReadOnlyAuthStorage`, which takes no lock, creates no
 * file or directory and cannot write. Its reads are answered the same way, from the credentials it
 * loaded (its `load`, private in its types): its own `read` hands back a command key as stored and
 * any other key resolved, so a resolved `!…` (from Pi's `$!` escape) cannot be told from a command.
 */
async function piAuthStorage(authPath: string, readOnly: boolean, notes: RefusalNotes, values: ConfigValues): Promise<SnapshotCredentialStore> {
  if (readOnly) {
    const storage = new (await piAuthStorageModule("ReadOnlyAuthStorage")).ReadOnlyAuthStorage(authPath);
    const load = (storage as unknown as { load?: () => Record<string, Credential | undefined> }).load;
    if (typeof load !== "function") throw new Error("Pi's ReadOnlyAuthStorage.load was not found where Usher expects it.");
    const stored: AuthFileReader = {
      read: async (options) => {
        options?.signal?.throwIfAborted();
        try {
          return load.call(storage);
        } catch (error) {
          throw openError(authPath) ?? error;
        }
      },
      forget: () => undefined,
    };
    // Pi's read-only store refuses every write and delete; it has no checked delete.
    const readOnly: CredentialWrites = {
      modify: (providerId, fn, options) => storage.modify(providerId, fn, options),
      delete: (providerId, options) => storage.delete(providerId, options),
    };
    return withoutFileText(withoutCommandKeys(readOnly, stored, values, notes));
  }
  const [{ AuthStorage }, { FileAuthStorageBackend }] = await Promise.all([piAuthStorageModule("AuthStorage"), piAuthStorageModule("FileAuthStorageBackend")]);
  const backend = new FileAuthStorageBackend(authPath);
  const stored = authFileReader(backend, authPath);
  let writable: CredentialStore | undefined;
  const opened = () => (writable ??= AuthStorage.create(authPath));
  // Only the writes: withoutCommandKeys answers the reads.
  const store: CredentialWrites = {
    modify: (providerId, fn, options) => opened().modify(providerId, fn, options),
    delete: (providerId, options) => opened().delete(providerId, options),
    // AuthStorage's delete (its parse of the file and its write), with `check` under the same hold of Pi's lock.
    deleteChecked: (providerId, check, options) =>
      backend.withLockAsync(async (current) => {
        const data = parseAuthFile(current);
        check(data[providerId]);
        delete data[providerId];
        return { result: undefined, next: JSON.stringify(data, null, 2) };
      }, options),
  };
  return withoutFileText(withoutCommandKeys(store, stored, values, notes));
}

/** Pi's tests and resolution of configured values (its core/resolve-config-value.js). */
interface ConfigValues {
  isCommandConfigValue(config: string): boolean;
  resolveConfigValue(config: string, env?: Record<string, string>): string | undefined;
}

/** Where a read records a refused stored key (`note`), and drops that note once the key is gone (`clear`). */
interface RefusalNotes {
  note(refused: RefusedSignIn): void;
  clear(refused: RefusedSignIn): void;
}

/**
 * A store over Pi's auth file: the writes of Pi's store (`store`), the reads answered here. Pi's read runs an API key
 * stored as a command (`!…`) to get the key, in a shell it finds then (on Windows possibly one in
 * the working directory), and when the file cannot be read it does so from its last snapshot of it.
 * Usher does not run such a key at all, so `read` is answered here from the credentials as the file
 * holds them (`stored`): a key Pi would take as a command (Pi's own test, isCommandConfigValue) is
 * left unresolved, as Pi leaves a command that fails, and `notes` records why (and drops the note
 * when the provider's key is not one); any other key is resolved by Pi's own resolveConfigValue,
 * given only that very value. Whatever the file holds or held, nothing is run. `list` names the
 * entries of the same credentials (as Pi's list does, resolving no key), so every read shares the
 * reader's one load; `snapshot` answers both from a single read of them. `modify` and `delete` stay
 * Pi's; after a write, the next read loads the file again, as Pi's.
 */
function withoutCommandKeys(
  store: CredentialWrites,
  stored: AuthFileReader,
  values: ConfigValues,
  notes: RefusalNotes,
): SnapshotCredentialStore {
  const written = async <T>(write: Promise<T>): Promise<T> => {
    try {
      return await write;
    } finally {
      stored.forget();
    }
  };
  const resolved = (providerId: string, credential: Credential | undefined): Credential | undefined => {
    const refused = commandKeyRefusal(providerId);
    if (credential?.type !== "api_key" || credential.key === undefined) {
      notes.clear(refused);
      return credential;
    }
    if (values.isCommandConfigValue(credential.key)) {
      notes.note(refused);
      return { ...credential, key: undefined };
    }
    notes.clear(refused);
    return { ...credential, key: values.resolveConfigValue(credential.key, credential.env) };
  };
  /** Reads answered from `credentials`, as the file held them at one load. */
  const readsOf = (credentials: Record<string, Credential | undefined>): CredentialReads => ({
    read: async (providerId, options) => {
      options?.signal?.throwIfAborted();
      return resolved(providerId, credentials[providerId]);
    },
    list: async (options) => {
      options?.signal?.throwIfAborted();
      return Object.entries(credentials).flatMap(([providerId, credential]) => (credential ? [{ providerId, type: credential.type }] : []));
    },
  });
  const loaded = async (options?: AuthOperationOptions): Promise<CredentialReads> => {
    options?.signal?.throwIfAborted();
    const reads = readsOf(await stored.read(options));
    options?.signal?.throwIfAborted();
    return reads;
  };
  return {
    read: async (providerId, options) => (await loaded(options)).read(providerId, options),
    list: async (options) => (await loaded(options)).list(options),
    snapshot: loaded,
    modify: (providerId, fn, options) => written(store.modify(providerId, fn, options)),
    delete: (providerId, options) => written(store.delete(providerId, options)),
    ...(store.deleteChecked && { deleteChecked: (providerId, check, options) => written(store.deleteChecked!(providerId, check, options)) }),
  };
}

/**
 * The credentials of Pi's auth file, from its text `current` (undefined: no file), as Pi's
 * AuthStorage parses it: a leading BOM dropped, no text holding none. Throws a SyntaxError (a
 * damaged file) when the text is not a JSON object.
 */
function parseAuthFile(current: string | undefined): Record<string, Credential | undefined> {
  const text = (current ?? "").replace(/^\uFEFF/, "");
  const parsed: unknown = text ? JSON.parse(text) : {};
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new SyntaxError("not an object");
  return parsed as Record<string, Credential | undefined>;
}

/** The credentials Pi's auth file holds (`read`), and a way to have the next read load it again. */
interface AuthFileReader {
  read(options?: AuthOperationOptions): Promise<Record<string, Credential | undefined>>;
  forget(): void;
}

/** `promise`, or the abort reason of `signal` once it aborts first (as Pi's raceWithAbortSignal). */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * The credentials Pi's auth file at `authPath` holds, unresolved, read as Pi's AuthStorage reads
 * them (its readLatestData): a stat tells whether the file changed (its size, times or identity;
 * Pi's getFileRevision), and only then is it loaded, under Pi's auth-file lock through `backend`,
 * so a write in progress (every writer holds that lock across a truncate and a write) is never
 * taken for the file's content. Reads arriving meanwhile share that one load. While the lock is
 * held a read waits (Pi takes over a lock held 30 s); one with a signal stops waiting when it aborts
 * and fails with the signal's reason, as Pi's does. No file holds none, and takes no lock. When the
 * load fails, a read that can be cancelled (one with a signal, as Pi's model runtime makes) fails,
 * for a damaged file with an AuthFileError, and one that cannot gets the last credentials read
 * (Pi's last snapshot). Only a file that cannot be parsed is remembered as damaged until it
 * changes; a load that failed otherwise (the lock, or the file itself) is tried again by the next
 * read. A stat or read error on the file other than no such file (busy or denied, say) fails every
 * read, with or without a signal, with an AuthFileReadError: it is never taken for no file, nor
 * answered from the last read.
 */
function authFileReader(
  backend: { withLockAsync<T>(fn: (current: string | undefined) => Promise<{ result: T }>, options?: AuthOperationOptions): Promise<T> },
  authPath: string,
): AuthFileReader {
  let last: { revision?: string; credentials: Record<string, Credential | undefined>; damaged: boolean } = { credentials: {}, damaged: false };
  let loading: { promise: Promise<void>; controller: AbortController; readers: number } | undefined;
  /** The file's revision, or undefined when there is no file. */
  const revisionOf = (): string | undefined => {
    let stats: fs.BigIntStats | undefined;
    try {
      stats = fs.statSync(authPath, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
      throw readErrorOn(authPath, error) ?? new AuthFileReadError(authPath, (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
    }
    return stats && `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  };
  const load = (signal: AbortSignal) =>
    backend
      .withLockAsync(
        async (current) => {
          const revision = revisionOf();
          try {
            last = { revision, credentials: parseAuthFile(current), damaged: false };
          } catch {
            last = { ...last, revision, damaged: true };
          }
          return { result: undefined };
        },
        { signal },
      )
      .catch((error: unknown) => {
        // Pi's read of the file under the lock failed: its error names only the file, never its text.
        throw readErrorOn(authPath, error) ?? error;
      });
  return {
    forget: () => {
      last = { ...last, revision: undefined };
    },
    read: async (options) => {
      options?.signal?.throwIfAborted();
      const revision = revisionOf();
      if (revision === undefined) {
        last = { credentials: {}, damaged: false };
      } else if (revision !== last.revision) {
        if (!loading) {
          const controller = new AbortController();
          const started = { promise: load(controller.signal), controller, readers: 0 };
          const done = () => {
            if (loading === started) loading = undefined;
          };
          started.promise.then(done, done);
          loading = started;
        }
        const shared = loading;
        shared.readers++;
        try {
          await raceWithSignal(shared.promise, options?.signal);
        } catch (error) {
          if (options?.signal || error instanceof AuthFileReadError) throw error;
        } finally {
          shared.readers--;
          if (shared.readers === 0 && loading === shared) {
            loading = undefined;
            shared.controller.abort();
          }
        }
      }
      if (last.damaged && options?.signal) throw new AuthFileError();
      return last.credentials;
    },
  };
}

/**
 * Leave a provider Usher refuses outright with no way to resolve a credential, so neither a
 * stored credential nor an environment variable makes it usable. Its models stay listed.
 */
function blockRefusedProviders(runtime: ModelRuntime): void {
  for (const providerId of Object.keys(REFUSED_PROVIDERS)) {
    const provider = runtime.getProvider(providerId);
    if (!provider) continue;
    runtime.registerNativeProvider({
      ...provider,
      auth: { apiKey: { name: provider.auth.apiKey?.name ?? provider.name, check: async () => undefined, resolve: async () => undefined } },
    });
  }
}

/** Whether an API-key resolution carries a Claude Pro/Max token anywhere (key, headers, env). */
function carriesClaudeToken(result: AuthResult): boolean {
  return [result.auth.apiKey, ...Object.values(result.auth.headers ?? {}), ...Object.values(result.env ?? {})].some(
    (value) => typeof value === "string" && isClaudeSubscriptionToken(value),
  );
}

/**
 * `apiKey` with the Claude-token rule: the environment it reads hides REFUSED_ENV and any value
 * holding a Claude Pro/Max token (so Pi moves on to its next source, as with the variable unset),
 * a credential handed in that is such a token is not used, and a resolution that still carries
 * one is dropped. Each refusal is noted by provider and reason, never by value.
 */
function guardedApiKey(providerId: string, apiKey: ApiKeyAuth, note: (refused: RefusedSignIn) => void): ApiKeyAuth {
  const env = (ctx: AuthContext): AuthContext => ({
    fileExists: (file) => ctx.fileExists(file),
    env: async (name) => {
      const value = await ctx.env(name);
      if (!value) return value;
      const refused = REFUSED_ENV[name] ?? (isClaudeSubscriptionToken(value) ? `a Claude Pro/Max token in ${name}, ${CLAUDE_TOKEN_REASON}` : undefined);
      if (!refused) return value;
      note({ providerId, kind: "not-allowed", reason: refused });
      return undefined;
    },
  });
  const refusedKey = (credential: ApiKeyCredential | undefined): boolean => {
    if (!isClaudeSubscriptionToken(credential?.key)) return false;
    note({ providerId, kind: "not-allowed", reason: `a Claude Pro/Max token given as an API key, ${CLAUDE_TOKEN_REASON}` });
    return true;
  };
  const guarded: ApiKeyAuth = {
    ...apiKey,
    resolve: async ({ ctx, credential, signal }) => {
      if (refusedKey(credential)) return undefined;
      const result = await apiKey.resolve({ ctx: env(ctx), credential, signal });
      if (!result || !carriesClaudeToken(result)) return result;
      note({ providerId, kind: "not-allowed", reason: `a Claude Pro/Max token, ${CLAUDE_TOKEN_REASON}` });
      return undefined;
    },
  };
  const check = apiKey.check;
  if (check) {
    guarded.check = async ({ ctx, credential, signal }) => (refusedKey(credential) ? undefined : check({ ctx: env(ctx), credential, signal }));
  }
  return guarded;
}

/**
 * Apply the Claude-token rule to every provider with a model on Anthropic's API, where Pi switches
 * to Claude Code's identity for such a token. (Other providers never send that identity; a token
 * stored for one is still hidden by the store.)
 */
function guardClaudeTokens(runtime: ModelRuntime, credentials: UsherCredentialStore): void {
  for (const provider of runtime.getProviders()) {
    const apiKey = provider.auth.apiKey;
    if (REFUSED_PROVIDERS[provider.id] || !apiKey) continue;
    if (!runtime.getModels(provider.id).some((model) => model.api === "anthropic-messages")) continue;
    runtime.registerNativeProvider({
      ...provider,
      auth: { ...provider.auth, apiKey: guardedApiKey(provider.id, apiKey, (refused) => credentials.noteRefused(refused)) },
    });
  }
}

/**
 * For an interface that offers sign-ins from inside (the terminal interface's /login, which lists
 * each provider's sign-in methods and starts the one chosen): an OAuth sign-in Usher
 * does not use is taken off its provider, so it is not offered and no flow can start; a provider
 * Usher refuses outright keeps its API-key entry, whose sign-in ends at once in Usher's refusal;
 * and the runtime's `login` refuses every sign-in Usher does not use before any flow starts (a
 * browser opens, a prompt is shown or anything is stored). The rule is signInRefusal's. An OAuth
 * sign-in it lets through presents what `usher login` presents (USHER_SIGN_IN_IDENTITY), whatever
 * name and device id the caller (Pi's /login: Pi's name, and an id from its in-memory settings) gave.
 */
function offerOnlySignInsUsherUses(runtime: ModelRuntime): void {
  for (const provider of runtime.getProviders()) {
    const { oauth, ...kept } = provider.auth;
    if (oauth && signInRefusal(provider.id, "oauth") !== undefined) runtime.registerNativeProvider({ ...provider, auth: kept });
  }
  for (const providerId of Object.keys(REFUSED_PROVIDERS)) {
    const provider = runtime.getProvider(providerId);
    const apiKey = provider?.auth.apiKey;
    if (!provider || !apiKey) continue;
    const login = async (): Promise<ApiKeyCredential> => {
      throw new Error(signInRefusalMessage(providerId, "api_key"));
    };
    runtime.registerNativeProvider({ ...provider, auth: { ...provider.auth, apiKey: { ...apiKey, login } } });
  }
  const login = runtime.login.bind(runtime);
  runtime.login = (providerId, type, interaction, options) => {
    const refusal = signInRefusalMessage(providerId, type);
    if (refusal) return Promise.reject(new Error(refusal));
    return login(providerId, type, interaction, type === "oauth" ? { ...options, ...USHER_SIGN_IN_IDENTITY } : options);
  };
}

/**
 * In every API-key sign-in through `runtime` (`usher login <provider>`, and /login inside `usher
 * code`), refuse a key Usher would not store (credentialRefusal: a key entered as a command, `!…`,
 * or a Claude Pro/Max token) as soon as it is entered: before Pi's write (which opens Pi's writable
 * store, takes the auth file's lock and stores the key) starts, so an existing file stays byte for
 * byte as it was, a machine without one gets none (piAuthStorage creates Pi's store at the first
 * write), and nothing runs the command. Pi stores what was typed as typed, so only a value that
 * itself starts with `!` is a command: `$!abc`, which Pi resolves to the literal key `!abc`, is
 * stored. The answer is not quoted. (UsherCredentialStore.modify refuses to store such a key as
 * well, for a sign-in that asks for its key another way.)
 */
function refuseKeysUsherWouldNotStore(runtime: ModelRuntime, isCommand: IsCommand): void {
  const login = runtime.login.bind(runtime);
  runtime.login = (providerId, type, interaction, options) => {
    if (type !== "api_key") return login(providerId, type, interaction, options);
    const guarded: AuthInteraction = {
      signal: interaction.signal,
      notify: (event) => interaction.notify(event),
      prompt: async (prompt) => {
        const answer = await interaction.prompt(prompt);
        if (prompt.type !== "secret" || typeof answer !== "string") return answer;
        const refusal = credentialRefusal(providerId, { type: "api_key", key: answer }, isCommand);
        if (refusal === COMMAND_KEY_REASON) throw new Error(commandKeyRefusalMessage(providerId));
        if (refusal) throw new Error(`Usher does not store ${refusal}.`);
        return answer;
      },
    };
    return login(providerId, type, guarded, options);
  };
}

/** A key Pi's auth file holds as a command; `replace`: the `usher login` command that replaces it, when `usher login` accepts the provider (replaceCommand). */
export interface StoredCommandKey extends RefusedSignIn {
  replace: string | undefined;
}

/**
 * The providers whose API key Pi's auth file holds as a command, with the reason, for `usher
 * status`, from `models` opened as status opens them (read-only: no lock, no file created,
 * nothing run).
 */
export async function storedCommandKeys({ runtime, credentials }: UsherModels): Promise<StoredCommandKey[]> {
  const refused = (await credentials.refusedSignIns()).filter((entry) => entry.kind === "command-key");
  return refused.map((entry) => ({ ...entry, replace: replaceCommand(runtime, entry.providerId) }));
}

/**
 * Usher's credential store over Pi's auth file at `authPath` (piAuthStorage; `readOnly` as in
 * openUsherModels), with no model runtime over it: the store openUsherModels builds its runtime on.
 * `replaceCommand`: as UsherCredentialStore's.
 */
export async function authFileCredentials(
  authPath: string,
  options: { readOnly?: boolean; replaceCommand?: (providerId: string, name: string) => string | undefined } = {},
): Promise<UsherCredentialStore> {
  const values = await piConfigValueModule();
  const notes: RefusalNotes = { note: (refused) => credentials.noteRefused(refused), clear: (refused) => credentials.clearRefused(refused) };
  const credentials: UsherCredentialStore = new UsherCredentialStore(await piAuthStorage(authPath, options.readOnly === true, notes, values), {
    isCommand: (value) => values.isCommandConfigValue(value),
    replaceCommand: options.replaceCommand,
  });
  return credentials;
}

export interface UsherModels {
  runtime: ModelRuntime;
  credentials: UsherCredentialStore;
}

/**
 * Usher's model runtime over Pi's auth file (`<Pi agent dir>/auth.json`, the agent dir from
 * PI_CODING_AGENT_DIR or ~/.pi/agent), with the sign-in rule applied. The start-up availability
 * pass runs offline and after the refused providers are blocked; `refreshOnCreate: false` skips it
 * (availability is then checked on first use). `readOnly` (for `usher status`) reads the auth file
 * without writing, locking or running anything (see `piAuthStorage`): a command key is then left
 * unresolved and noted, as in every runtime (withoutCommandKeys); a sign-in is never refreshed. Every other runtime
 * refuses an API-key sign-in that enters a key Usher would not store (refuseKeysUsherWouldNotStore).
 * `signInsFromInside` (for the terminal interface, whose /login signs in through this runtime)
 * offers and starts only the sign-ins Usher uses (see `offerOnlySignInsUsherUses`).
 */
export async function openUsherModels(
  options: { refreshOnCreate?: boolean; readOnly?: boolean; signInsFromInside?: boolean } = {},
): Promise<UsherModels> {
  const [{ getAgentDir }, { ModelRuntime }, values, { registerLazyOAuthFlows }, { registerLazyBedrockProvider }] = await Promise.all([
    piConfigModule(),
    piModelRuntimeModule(),
    piConfigValueModule(),
    import("@earendil-works/pi-ai/lazy-oauth"),
    import("@earendil-works/pi-ai/lazy-bedrock-provider"),
  ]);
  // Pi loads its OAuth flows (sign-in and refresh) and its Bedrock provider (with the AWS SDK)
  // through computed import specifiers, which a bundler cannot follow: in the bundle they would
  // name files beside the chunk that do not exist. Pi's own hooks for bundlers replace them with
  // literal imports, each still loaded on first use. They load the same modules from Pi's package
  // unbundled, so both outputs take this one path. Registered before any runtime exists; which
  // sign-ins are used is still decided by the credential store below, not by what is loadable.
  registerLazyOAuthFlows();
  registerLazyBedrockProvider();
  // The runtime is created over the store, so the store reaches it once it exists.
  let created: ModelRuntime | undefined;
  const credentials = await authFileCredentials(path.join(getAgentDir(), "auth.json"), {
    readOnly: options.readOnly,
    replaceCommand: (providerId, name) => created && replaceCommand(created, providerId, name),
  });
  // Read-only, a damaged file fails here with an AuthFileError (one that cannot be read, with an
  // AuthFileReadError) rather than inside Pi's passes.
  if (options.readOnly) await credentials.list();
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  created = runtime;
  blockRefusedProviders(runtime);
  guardClaudeTokens(runtime, credentials);
  if (!options.readOnly) refuseKeysUsherWouldNotStore(runtime, (value) => values.isCommandConfigValue(value));
  if (options.signInsFromInside) offerOnlySignInsUsherUses(runtime);
  if (options.refreshOnCreate !== false) {
    await runtime.refresh({ allowNetwork: false });
    // Blocking a provider also starts a background refresh (Pi's registerNativeProvider). When
    // its availability pass started after this one, this one returned without writing the
    // snapshot new sessions pick a model from; one more pass, now the latest, writes it.
    await runtime.getAvailable();
  }
  return { runtime, credentials };
}

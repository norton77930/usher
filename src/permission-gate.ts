// Permission gate: decides, for each tool call of a tool round, whether it runs, asks the user
// first, or does not run, from the profile, the session's current mode and what the session has
// already allowed. It knows nothing about ACP or a terminal: whatever asks the user (an ACP
// permission request, a menu) is handed to it by the caller, which also shows the question.
//
// Where later work plugs in:
// - decideWithoutAsking(): rules that settle a call without asking. By tool kind (toolKind(), and
//   the profile's runWithoutAsking for the mode), and by path: a file tool call whose target is
//   outside the working directory asks (working-directory.ts).
// - PermissionChoice / choicesFor(): what a permission request offers for a given call.
// - PermissionGate: one per session, so per-session state (what the session allowed) lives here.
import type { ExtensionFactory, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import type { Profile, ToolKind } from "./profile.ts";
import { staysInWorkingDirectory } from "./working-directory.ts";

/** A tool call as the gate sees it: Pi's call id, the tool's name and the call's arguments. */
export interface GatedToolCall {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
}

/**
 * An answer a permission request offers. Cancelling the turn is always possible besides these.
 * `allow-for-session`: run this call, and from now on, until the session ends, run without asking
 * every call of the same tool whose input is exactly the same (the same fields with the same
 * values: for a shell command, byte for byte the same command text and the same timeout). Offered
 * only for the tool kinds the profile lists in `allowForSession`.
 */
export type PermissionChoice = "allow-once" | "allow-for-session" | "reject";

/** A permission request: the call and the choices to offer for it, in this order. */
export interface PermissionQuestion {
  call: GatedToolCall;
  choices: readonly PermissionChoice[];
}

/**
 * The user's answer: one of the offered choices, `cancel` (end the turn), or `unanswered` (no
 * usable answer: the call was never shown, the request failed, an unknown option came back).
 */
export type PermissionAnswer = PermissionChoice | "cancel" | "unanswered";

/**
 * Asks the user. `cancelled` aborts when the turn is cancelled: the asker should then not start
 * asking; an answer that comes after it is ignored. Throwing counts as no answer.
 */
export type AskUser = (question: PermissionQuestion, cancelled: AbortSignal) => Promise<PermissionAnswer>;

/**
 * What became of a tool call's permission. Only `run` lets the call run. `refused`: the user
 * rejected it. `cancelled`: the user cancelled the turn; the turn ends. `unanswered`: no usable
 * answer.
 */
export type ToolDecision = "run" | "refused" | "cancelled" | "unanswered";

/** What a decision needs besides the call: the mode at this moment, the asker, the turn's cancel. */
export interface DecisionContext {
  modeId: string;
  ask: AskUser;
  cancelled: AbortSignal;
}

export interface PermissionGate {
  /**
   * Whether `call`, about to run, may run. Asks only when the rules leave it open, and waits for
   * the answer with no timeout unless the turn is cancelled: then the decision is `cancelled` at
   * once. Throws if the asker throws; the caller treats that as no answer.
   */
  decide(call: GatedToolCall, context: DecisionContext): Promise<ToolDecision>;
}

const ASK_CHOICES: readonly PermissionChoice[] = ["allow-once", "reject"];
const ASK_CHOICES_WITH_SESSION: readonly PermissionChoice[] = ["allow-once", "allow-for-session", "reject"];

const DECISION_OF: Record<PermissionAnswer, ToolDecision> = {
  "allow-once": "run",
  "allow-for-session": "run",
  reject: "refused",
  cancel: "cancelled",
  unanswered: "unanswered",
};

/** The kind of each of Pi's built-in tools. */
const BUILTIN_TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
  read: "read",
  grep: "read",
  find: "read",
  ls: "read",
  edit: "edit",
  write: "edit",
  bash: "shell",
  powershell: "shell",
};

/**
 * The kind of the tool named `toolName`: a Pi built-in tool's, `mcp` for an MCP tool (Pi names
 * every MCP tool `mcp__<server>__<tool>`), else none. A tool of no kind runs unasked only in a
 * mode that lets every tool call run.
 */
export function toolKind(toolName: string): ToolKind | undefined {
  if (Object.hasOwn(BUILTIN_TOOL_KINDS, toolName)) return BUILTIN_TOOL_KINDS[toolName];
  if (toolName.startsWith("mcp__")) return "mcp";
  return undefined;
}

/** What a session's gate knows besides its profile. */
export interface PermissionGateOptions {
  /**
   * The session's working directory. A file tool call whose target lies outside it asks, unless
   * the mode lets every tool call run. Unset: every file tool call that names a path asks.
   */
  workingDirectory?: string;
  /**
   * Absolute paths of folders a file tool call may not reach without asking even where the
   * working directory contains them: Usher's home and the folder of the sign-in file. A target in
   * one (after links are resolved, compared as with the working directory) counts as outside it.
   */
  alwaysOutside?: readonly string[];
}

/** The permission gate of one session of `profile`. */
export function createPermissionGate(profile: Profile, { workingDirectory, alwaysOutside = [] }: PermissionGateOptions = {}): PermissionGate {
  /**
   * The calls the user allowed for the rest of the session, by `sessionKey`. In memory only:
   * a new gate (a new session, or a stored one loaded again) starts empty.
   */
  const allowedForSession = new Set<string>();

  /** The call's key for a session allowance, or `undefined` when its kind may not be allowed so. */
  function allowanceKey(call: GatedToolCall): string | undefined {
    const kind = toolKind(call.toolName);
    if (kind === undefined || !profile.allowForSession.includes(kind)) return undefined;
    return sessionKey(call);
  }

  /**
   * A decision reached without asking, or `ask`: from what the profile lets `modeId` run, what
   * the session allowed and, for a file tool call, whether its target is inside the working
   * directory.
   */
  async function decideWithoutAsking(call: GatedToolCall, modeId: string, key: string | undefined): Promise<"run" | "ask"> {
    // Own keys only: a mode id such as `constructor` names no mode.
    const runs = Object.hasOwn(profile.runWithoutAsking, modeId) ? profile.runWithoutAsking[modeId] : undefined;
    if (runs === "all") return "run";
    if (key !== undefined && allowedForSession.has(key)) return "run";
    const kind = toolKind(call.toolName);
    if (!(Array.isArray(runs) && kind !== undefined && runs.includes(kind))) return "ask";
    return (await staysInWorkingDirectory(call.toolName, call.input, workingDirectory, alwaysOutside)) ? "run" : "ask";
  }

  return {
    async decide(call, { modeId, ask, cancelled }) {
      if (cancelled.aborted) return "cancelled";
      // Taken before anything is awaited, so the call allowed is the call as it was asked about.
      const key = allowanceKey(call);
      const unasked = await decideWithoutAsking(call, modeId, key);
      // Judging a path takes file system calls: the turn may have been cancelled meanwhile.
      if (cancelled.aborted) return "cancelled";
      if (unasked === "run") return "run";
      const choices = key === undefined ? ASK_CHOICES : ASK_CHOICES_WITH_SESSION;
      const answer = await unlessAborted(ask({ call, choices }, cancelled), cancelled);
      // Whatever the user answered, an answer after the cancel does not let the call run.
      if (cancelled.aborted) return "cancelled";
      // A choice that was not offered is no answer.
      if (answer === undefined || !(answer === "cancel" || answer === "unanswered" || choices.includes(answer))) return "unanswered";
      if (answer === "allow-for-session" && key !== undefined) allowedForSession.add(key);
      return DECISION_OF[answer] ?? "unanswered";
    },
  };
}

/**
 * The key under which a session allowance holds `call`: its tool's name and its whole input, so
 * that only a call that would do exactly the same matches. The input is written as JSON with each
 * object's keys sorted (their order changes nothing a tool does); strings, numbers, booleans and
 * `null` as JSON writes them, so two strings match only when they are the same character for
 * character. `undefined` when the input holds anything JSON does not write exactly (`undefined`,
 * a number that is not finite, a function, an object other than a plain one or an array): such a
 * call is not offered the allowance.
 */
function sessionKey(call: GatedToolCall): string | undefined {
  const canonical = (value: unknown): string | undefined => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
    if (Array.isArray(value)) {
      const items = value.map(canonical);
      return items.every((item) => item !== undefined) ? `[${items.join(",")}]` : undefined;
    }
    if (typeof value === "object") {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return undefined;
      const entries: string[] = [];
      for (const name of Object.keys(value).sort()) {
        const item = canonical((value as Record<string, unknown>)[name]);
        if (item === undefined) return undefined;
        entries.push(`${JSON.stringify(name)}:${item}`);
      }
      return `{${entries.join(",")}}`;
    }
    return undefined;
  };
  const input = canonical(call.input);
  return input === undefined ? undefined : `${JSON.stringify(call.toolName)}:${input}`;
}

/** The tool result the model receives for a call that did not run. */
const NOT_RUN_REASON: Record<Exclude<ToolDecision, "run">, string> = {
  refused: "The user refused this tool call, so it did not run.",
  cancelled: "The user cancelled the turn, so this tool call did not run.",
  unanswered: "Permission for this tool call could not be obtained, so it did not run.",
};

/**
 * The Pi hook of the gate: every tool call waits here for `decider.decide` (the running turn's
 * decision) and runs only on `run`. Any other decision, no decider (no running turn), or an error
 * blocks the call; Pi then reports it failed with the reason as its result. `cancelled` also
 * aborts the run, which ends the turn. Belongs before any hook that reports a call as running,
 * so a blocked call is never reported running.
 */
export function permissionExtension(decider: { decide?: (call: GatedToolCall) => Promise<ToolDecision> }): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
      let decision: ToolDecision = "unanswered";
      try {
        if (decider.decide) {
          decision = await decider.decide({ id: event.toolCallId, toolName: event.toolName, input: event.input as Record<string, unknown> });
        }
      } catch {
        decision = "unanswered";
      }
      if (decision === "run") return undefined;
      if (decision === "cancelled") {
        try {
          ctx.abort();
        } catch {
          // The call is blocked below whether or not the abort took.
        }
      }
      return { block: true, reason: NOT_RUN_REASON[decision] ?? NOT_RUN_REASON.unanswered };
    });
  };
}

/**
 * `promise`'s value, or `undefined` as soon as `signal` aborts. The promise is left to settle on
 * its own; once aborted, its value or error is ignored.
 */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

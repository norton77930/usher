// The terminal interface's side of a session (terminal.ts builds the session): the permission gate
// asks through a menu of the interface, and the mode is changed from inside it, by `/mode` or a
// shortcut, and shown in the footer. The gate itself (permission-gate.ts) is the one the ACP
// adapter uses; only the asker differs. Nothing here loads Pi: its types only.
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  createPermissionGate,
  permissionExtension,
  type AskUser,
  type GatedToolCall,
  type PermissionChoice,
  type ToolDecision,
} from "./permission-gate.ts";
import type { Profile } from "./profile.ts";

/**
 * The menu entry of each answer the gate offers. `allow-for-session` is offered only where the gate
 * says (a shell command of the coding profile), and allows the same command, exactly, until the
 * session ends.
 */
const CHOICE_LABELS: Readonly<Record<PermissionChoice, string>> = {
  "allow-once": "Allow once",
  "allow-for-session": "Allow this exact command for the rest of this session",
  reject: "Reject",
};

/** The menu entry that ends the turn; always offered, after the gate's choices. */
export const CANCEL_TURN = "Cancel the turn";

/** The shortcut that moves to the next mode. Pi reserves Shift+Tab. */
export const MODE_SHORTCUT = "alt+m";

/** The footer status key of the mode. */
const MODE_STATUS = "usher-mode";

/**
 * `text` with every control character other than a line break shown as an escape, so a command
 * cannot hide part of itself or redraw the screen while it is being asked about.
 */
function visible(text: string): string {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, (c) => (c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

/**
 * What a tool call would do, as the menu shows it: the whole command of a shell tool, the path of a
 * file tool, else all of its arguments.
 */
export function askedAbout(call: GatedToolCall): string {
  const { command, path } = call.input;
  if (typeof command === "string") return visible(command);
  if (typeof path === "string") return visible(path);
  return visible(JSON.stringify(call.input, null, 2) ?? "");
}

/**
 * The gate's asker for the terminal: a menu of the interface with one entry per choice the
 * question offers, in its order, then Cancel the turn. Closing the menu (Escape) cancels the turn,
 * as does a cancel of the turn while it is open (the menu closes).
 */
export function terminalAsker(ui: Pick<ExtensionUIContext, "select">): AskUser {
  return async ({ call, choices }, cancelled) => {
    if (cancelled.aborted) return "cancel";
    const entries = choices.map((choice) => ({ choice, label: CHOICE_LABELS[choice] }));
    const title = `Allow ${call.toolName}?\n${askedAbout(call)}`;
    const answer = await ui.select(title, [...entries.map((entry) => entry.label), CANCEL_TURN], { signal: cancelled });
    if (answer === undefined || answer === CANCEL_TURN) return "cancel";
    return entries.find((entry) => entry.label === answer)?.choice ?? "unanswered";
  };
}

/** A header for the interface in place of Pi's, built when the session starts (terminal.ts). */
export type HeaderFactory = Parameters<ExtensionUIContext["setHeader"]>[0];

export interface TerminalControlsOptions {
  /** The session's working directory: file tool calls outside it ask (permission-gate.ts). */
  workingDirectory: string;
  /** Folders judged outside the working directory even inside it (adapter.ts usherOwnFolders). */
  alwaysOutside?: readonly string[];
  /** Replaces Pi's start-up header. Unset: Pi's header stays. */
  header?: HeaderFactory;
  /** A warning shown in the interface when the session starts. */
  notice?: string;
}

/**
 * The extensions that connect one session of `profile` to the terminal interface: the permission
 * gate's hook, asking through the interface's menu, and the mode command, shortcut and footer
 * status. Each session gets its own gate and starts in the profile's starting mode. With no
 * interface to ask through (the session was not bound to one), every call that would ask is
 * refused.
 */
export function terminalControls(profile: Profile, { workingDirectory, alwaysOutside, header, notice }: TerminalControlsOptions): ExtensionFactory[] {
  const modes = profile.modes.availableModes;
  const gate = createPermissionGate(profile, { workingDirectory, alwaysOutside });
  let modeId = profile.modes.currentModeId;
  // The context of the bound session, whose `ui` and `signal` are read when used.
  let context: ExtensionContext | undefined;

  const decider = {
    async decide(call: GatedToolCall): Promise<ToolDecision> {
      const ctx = context;
      // Fail closed: nothing to ask through.
      if (!ctx?.hasUI) return gate.decide(call, { modeId, ask: async () => "unanswered", cancelled: new AbortController().signal });
      const cancelled = ctx.signal ?? new AbortController().signal;
      return gate.decide(call, { modeId, ask: terminalAsker(ctx.ui), cancelled });
    },
  };

  const showMode = (ctx: ExtensionContext) => ctx.ui.setStatus(MODE_STATUS, `mode: ${modeId}`);
  const setMode = (ctx: ExtensionContext, next: string) => {
    modeId = next;
    showMode(ctx);
    const mode = modes.find((m) => m.id === next);
    ctx.ui.notify(`Mode: ${next}. ${mode?.description ?? ""}`.trim(), "info");
  };

  const controls: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.on("session_start", (_event, ctx) => {
      context = ctx;
      if (!ctx.hasUI) return;
      showMode(ctx);
      if (header) ctx.ui.setHeader(header);
      if (notice) ctx.ui.notify(notice, "warning");
    });
    pi.registerCommand("mode", {
      description: `Show or change the permission mode (${modes.map((m) => m.id).join(", ")})`,
      getArgumentCompletions: (prefix) => {
        const items = modes.filter((m) => m.id.startsWith(prefix.trim().toLowerCase())).map((m) => ({ value: m.id, label: m.id, description: m.description ?? undefined }));
        return items.length > 0 ? items : null;
      },
      handler: async (args, ctx) => {
        const wanted = args.trim().toLowerCase();
        if (wanted) {
          if (!modes.some((m) => m.id === wanted)) {
            ctx.ui.notify(`No mode is named ${visible(args.trim())}. Modes: ${modes.map((m) => m.id).join(", ")}.`, "error");
            return;
          }
          setMode(ctx, wanted);
          return;
        }
        const entries = modes.map((m) => ({ id: m.id, label: `${m.id}${m.id === modeId ? " (current)" : ""}: ${m.description ?? m.name}` }));
        const answer = await ctx.ui.select(`Mode (now ${modeId})`, entries.map((entry) => entry.label));
        const chosen = entries.find((entry) => entry.label === answer);
        if (chosen) setMode(ctx, chosen.id);
      },
    });
    pi.registerShortcut(MODE_SHORTCUT, {
      description: "Next permission mode",
      handler: (ctx) => {
        const index = modes.findIndex((m) => m.id === modeId);
        setMode(ctx, modes[(index + 1) % modes.length]!.id);
      },
    });
  };

  return [permissionExtension(decider), controls];
}

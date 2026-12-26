import {
  DEFAULT_EXCLUSIONS,
  DEFAULT_WS_URL,
  normalizeSyncServerUrl
} from "@codesync/shared";
import * as vscode from "vscode";

export function getServerUrl(): string {
  const value = vscode.workspace
    .getConfiguration("codesync")
    .get<string>("serverUrl");
  const raw = (value && value.trim()) || DEFAULT_WS_URL;
  const normalized = normalizeSyncServerUrl(raw);
  if (!normalized.ok) {
    throw new Error(
      `Invalid codesync.serverUrl (${raw}). ${normalized.reason} Use ws://127.0.0.1:1234 for local development or wss://host for a TLS-terminated server.`
    );
  }
  return normalized.url;
}

export function getExcludePatterns(): string[] {
  const extra =
    vscode.workspace.getConfiguration("codesync").get<string[]>("exclude") ?? [];
  return [...new Set([...DEFAULT_EXCLUSIONS, ...extra])];
}

export function getConfiguredDisplayName(): string {
  return (
    vscode.workspace
      .getConfiguration("codesync")
      .get<string>("displayName")
      ?.trim() ?? ""
  );
}

export async function resolveDisplayName(
  context: vscode.ExtensionContext
): Promise<string | undefined> {
  const configured = getConfiguredDisplayName();
  if (configured) {
    return configured;
  }

  const remembered = context.globalState.get<string>("codesync.displayName");
  const name = await vscode.window.showInputBox({
    prompt: "Display name for this CodeSync session",
    value: remembered || guessUserName(),
    ignoreFocusOut: true,
    validateInput: (value) =>
      value.trim().length === 0 ? "Enter a display name" : undefined
  });

  if (!name) {
    return undefined;
  }

  const trimmed = name.trim();
  await context.globalState.update("codesync.displayName", trimmed);
  return trimmed;
}

function guessUserName(): string {
  return (
    process.env.USER ||
    process.env.USERNAME ||
    "Developer"
  );
}

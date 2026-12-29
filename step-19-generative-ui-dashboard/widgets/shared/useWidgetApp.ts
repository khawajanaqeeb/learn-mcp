import { useCallback, useEffect, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";

interface TextContentBlock {
  type: string;
  text?: string;
}

interface ToolResultLike {
  isError?: boolean;
  structuredContent?: unknown;
  content?: TextContentBlock[];
}

export function parseToolPayload<T>(result: ToolResultLike | null | undefined): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const textBlock = result.content?.find(
    (item): item is { type: "text"; text: string } =>
      item.type === "text" && typeof item.text === "string",
  );
  if (!textBlock) return null;
  try {
    return JSON.parse(textBlock.text) as T;
  } catch {
    return null;
  }
}

export function extractErrorMessage(result: ToolResultLike | null | undefined): string | null {
  if (!result?.isError) return null;
  const textBlock = result.content?.find(
    (item): item is { type: "text"; text: string } =>
      item.type === "text" && typeof item.text === "string",
  );
  return textBlock?.text ?? "The server returned an error.";
}

export function useWidgetApp<TPayload>(widgetName: string) {
  const [payload, setPayload] = useState<TPayload | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [safeArea, setSafeArea] = useState({ top: 0, right: 0, bottom: 0, left: 0 });

  const { app, isConnected, error } = useApp({
    appInfo: { name: widgetName, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const errMsg = extractErrorMessage(result);
        if (errMsg) {
          setToolError(errMsg);
          return;
        }
        setToolError(null);
        const parsed = parseToolPayload<TPayload>(result);
        if (parsed !== null) {
          setPayload(parsed);
        }
      };
      createdApp.onhostcontextchanged = (ctx) => {
        if (ctx.safeAreaInsets) {
          setSafeArea({
            top: ctx.safeAreaInsets.top ?? 0,
            right: ctx.safeAreaInsets.right ?? 0,
            bottom: ctx.safeAreaInsets.bottom ?? 0,
            left: ctx.safeAreaInsets.left ?? 0,
          });
        }
      };
    },
  });

  useHostStyles(app, app?.getHostContext());
  const theme = useDocumentTheme();

  useEffect(() => {
    if (theme) {
      document.documentElement.setAttribute("data-theme", theme);
    }
  }, [theme]);

  useEffect(() => {
    const insets = app?.getHostContext()?.safeAreaInsets;
    if (insets) {
      setSafeArea({
        top: insets.top ?? 0,
        right: insets.right ?? 0,
        bottom: insets.bottom ?? 0,
        left: insets.left ?? 0,
      });
    }
  }, [app, isConnected]);

  const callTool = useCallback(
    async <TResult = unknown>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ data: TResult | null; error: string | null }> => {
      if (!app) {
        return { data: null, error: "Widget is not connected to the host yet." };
      }
      try {
        const result = await app.callServerTool({ name, arguments: args });
        const errMsg = extractErrorMessage(result);
        if (errMsg) {
          return { data: null, error: errMsg };
        }
        return { data: parseToolPayload<TResult>(result), error: null };
      } catch (err) {
        return {
          data: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    [app],
  );

  const sendMessage = useCallback(
    async (text: string) => {
      if (!app) return;
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text }],
      });
    },
    [app],
  );

  const updateModelContext = useCallback(
    async (text: string) => {
      if (!app || typeof app.updateModelContext !== "function") return;
      try {
        await app.updateModelContext({
          content: [{ type: "text", text }],
        });
      } catch {
        // Older hosts may not implement updateModelContext; fail gracefully.
      }
    },
    [app],
  );

  return {
    app,
    isConnected,
    connectionError: error?.message ?? null,
    payload,
    setPayload,
    toolError,
    setToolError,
    theme,
    safeArea,
    callTool,
    sendMessage,
    updateModelContext,
  };
}

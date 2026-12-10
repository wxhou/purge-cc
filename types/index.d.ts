declare module "claude-code" {
  interface PluginState {
    "purge-cc:enabled": boolean;
    "purge-cc:tuning": {
      boost: boolean;
      injectPosition: "head" | "tail" | "both";
      rewind: boolean;
      refusalRetry: boolean;
      refusalDecompose: boolean;
      autoContinue: boolean;
      autoContinueMax: number;
      contextManagement: boolean;
    };
    "purge-cc:retry": {
      retries: number;
      lastTurnId: string;
      lastAt: number;
      source: string;
    };
  }
}

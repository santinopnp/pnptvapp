/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_AUTHENTIK_URL: string;
  readonly VITE_AUTHENTIK_CLIENT_ID: string;
  readonly VITE_DIRECTUS_URL: string;
  readonly VITE_RESTREAMER_URL: string;
  readonly VITE_AMPACHE_URL: string;
  readonly VITE_CALCOM_URL: string;
  readonly VITE_ELEMENT_URL: string;
  readonly VITE_BLUESKY_URL: string;
  readonly VITE_APP_URL: string;
  readonly VITE_MUX_DATA_ENV_KEY: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "mux-embed" {
  type MuxData = Record<string, unknown> & { env_key: string };
  interface MuxMonitorOptions {
    debug?: boolean;
    hlsjs?: unknown;
    Hls?: unknown;
    data: MuxData;
  }
  const mux: {
    monitor: (video: HTMLVideoElement, opts: MuxMonitorOptions) => void;
    destroyMonitor: (video: HTMLVideoElement) => void;
  };
  export default mux;
}

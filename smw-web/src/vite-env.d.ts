/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
  readonly VITE_AUTH_BASE?: string;
  readonly VITE_ADM_LOGIN_BASE?: string;
  readonly VITE_PUBLIC_BASE?: string;
  readonly VITE_DEFAULT_APP_CODE?: string;
  readonly VITE_DEV_PERMISSIVE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

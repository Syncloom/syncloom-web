import { session } from './session.svelte';

/** Version of this web build. */
export const webVersion: string = __APP_VERSION__;

/** True when the server reports a different version than this web build (a stale page or image). */
export const versionMismatch = () => !!session.serverVersion && session.serverVersion !== webVersion;

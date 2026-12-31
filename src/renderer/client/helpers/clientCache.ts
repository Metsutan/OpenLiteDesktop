// Copyright (C) 2025  HighLite

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.

// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

export const OPENSPELL_ASSETS_URL = 'https://api.openspell.dev/assetsClient';
export const OPENSPELL_CLIENT_CDN_BASE = 'https://cdn.openspell.dev/js/client';

export const LEGACY_CLIENT_BUNDLE_KEY = 'highSpellClient';
export const CLIENT_LAST_VERSION_KEY = 'clientLastVersion';
export const CLIENT_CACHE_META_KEY = 'clientCacheMeta';
export const CLIENT_BUNDLE_KEY_PREFIX = 'highSpellClient:';

export interface AssetsClientManifest {
    code?: number;
    msg?: string;
    data: {
        latestClientVersion: number | string;
        latestServerVersion?: number | string;
        clientBundleHash?: string;
        [key: string]: unknown;
    };
}

export interface ClientCacheMeta {
    version: number | string;
    hash: string | null;
    etag: string | null;
    cacheKey: string;
    bundleKey: string;
}

export interface ResourceStore {
    getItem<T = unknown>(keyName: string): Promise<T | null>;
    setItem<T = unknown>(keyName: string, value: T): Promise<boolean>;
    deleteItem(keyName: string): Promise<boolean>;
}

export interface HookReflector {
    hasSavedHooks(): Promise<boolean>;
    loadHooksFromSource(source: string): Promise<void>;
    loadHooksFromDB(): Promise<void>;
}

export interface ResolveClientOptions {
    resources: ResourceStore;
    reflector: HookReflector;
    fetchImpl?: typeof fetch;
    now?: () => number;
    assetsUrl?: string;
    cdnBaseUrl?: string;
    scheduleHookRefresh?: (fn: () => Promise<void>) => void;
}

// --- MULTI-SCOPE INJECTION ---
// Drops a scope-capturing probe into every module.
// When get() is called, it searches all scopes until it finds the requested variable.
const MULTI_SCOPE_HOOK_CODE = `window.ryeliteScopes = window.ryeliteScopes || [];
        window.ryeliteScopes.push(function (a) {
            return eval(a);
        });
        if (!document.client) {
            document.client = {};
            document.client.get = function (a) {
                for (let i = 0; i < window.ryeliteScopes.length; i++) {
                    try {
                        let res = window.ryeliteScopes[i](a);
                        if (res !== undefined) return res;
                    } catch (e) {}
                }
            };
            document.client.set = function (a, b) {
                for (let i = 0; i < window.ryeliteScopes.length; i++) {
                    try {
                        window.ryeliteScopes[i](a + " = " + b);
                        return;
                    } catch (e) {}
                }
            };
        }`;

export function injectMultiScopeHooks(clientSource: string): string {
    if (clientSource.includes('"use strict";')) {
        // Inject the probe right after the strict mode declaration of every module
        return clientSource.replace(
            /"use strict";/g,
            '"use strict";' + MULTI_SCOPE_HOOK_CODE
        );
    }
    // Fallback for non-strict files
    return clientSource.replace(/\{/, '{' + MULTI_SCOPE_HOOK_CODE);
}

export function normalizeBundleHash(hash: unknown): string | null {
    if (typeof hash !== 'string') return null;
    const trimmed = hash.trim();
    return trimmed.length > 0 ? trimmed : null;
}

export function normalizeEtag(etag: string | null | undefined): string | null {
    if (!etag) return null;
    const cleaned = etag.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').trim();
    return cleaned.length > 0 ? cleaned : null;
}

export function buildClientCacheKey(
    version: number | string,
    hash: string | null,
    etag: string | null
): string {
    if (hash) {
        return `${version}-${hash}`;
    }
    if (etag) {
        return `${version}-etag-${etag}`;
    }
    return `${version}`;
}

export function buildClientBundleUrl(
    version: number | string,
    hash: string | null,
    now: number,
    cdnBaseUrl: string = OPENSPELL_CLIENT_CDN_BASE
): string {
    const baseUrl = `${cdnBaseUrl}/client.${version}.js`;
    if (hash) {
        return `${baseUrl}?v=${encodeURIComponent(hash)}`;
    }
    return `${baseUrl}?t=${now}`;
}

async function fetchRemoteEtag(
    version: number | string,
    fetchImpl: typeof fetch,
    now: number,
    cdnBaseUrl: string
): Promise<string | null> {
    try {
        const headUrl = `${cdnBaseUrl}/client.${version}.js?t=${now}`;
        const headResponse = await fetchImpl(headUrl, {
            method: 'HEAD',
            cache: 'no-store',
        });
        if (!headResponse.ok) {
            return null;
        }
        return normalizeEtag(headResponse.headers.get('etag'));
    } catch (error) {
        console.warn(
            '[OpenLite Loader] Failed to inspect client ETag via HEAD fallback:',
            error
        );
        return null;
    }
}

export async function obtainCachedGameClient(
    options: ResolveClientOptions
): Promise<string> {
    const {
        resources,
        reflector,
        fetchImpl = fetch,
        now = () => Date.now(),
        assetsUrl = OPENSPELL_ASSETS_URL,
        cdnBaseUrl = OPENSPELL_CLIENT_CDN_BASE,
        scheduleHookRefresh = fn => {
            setTimeout(() => {
                void fn();
            }, 200);
        },
    } = options;

    // Fetch assets manifest bypassing HTTP/Electron caches
    const manifestUrl = `${assetsUrl}?t=${now()}`;
    const manifestResponse = await fetchImpl(manifestUrl, {
        cache: 'no-store',
    });
    if (!manifestResponse.ok) {
        throw new Error(
            `Failed to fetch OpenSpell assets manifest (${manifestResponse.status})`
        );
    }
    const manifest = (await manifestResponse.json()) as AssetsClientManifest;
    const remoteVersion = manifest.data.latestClientVersion;
    const remoteHash = normalizeBundleHash(manifest.data.clientBundleHash);

    // Fallback: when clientBundleHash is absent, check CDN ETag via HEAD
    const remoteEtag = remoteHash
        ? null
        : await fetchRemoteEtag(remoteVersion, fetchImpl, now(), cdnBaseUrl);

    const targetCacheKey = buildClientCacheKey(
        remoteVersion,
        remoteHash,
        remoteEtag
    );
    const targetBundleKey = `${CLIENT_BUNDLE_KEY_PREFIX}${targetCacheKey}`;

    const cachedMeta = await resources.getItem<ClientCacheMeta>(
        CLIENT_CACHE_META_KEY
    );
    const savedHooks = await reflector.hasSavedHooks();

    const versionMatches =
        cachedMeta != null &&
        String(cachedMeta.version) === String(remoteVersion);
    const hashMatches = remoteHash
        ? cachedMeta?.hash === remoteHash
        : remoteEtag
          ? cachedMeta?.etag === remoteEtag
          : true;
    const cacheKeyMatches = cachedMeta?.cacheKey === targetCacheKey;

    let cachedBundle: string | null = null;
    if (versionMatches && hashMatches && cacheKeyMatches && savedHooks) {
        cachedBundle = await resources.getItem<string>(cachedMeta.bundleKey);
    }

    if (cachedBundle) {
        console.log(
            `[OpenLite Loader] OpenSpell Client (${targetCacheKey}) is up to date.`
        );
        await reflector.loadHooksFromDB();
        const bundleForRefresh = cachedBundle;
        scheduleHookRefresh(async () => {
            await reflector.loadHooksFromSource(bundleForRefresh);
        });
        return cachedBundle;
    }

    console.log(
        `[OpenLite Loader] OpenSpell Client cache miss (cached=${cachedMeta?.cacheKey ?? 'none'}, remote=${targetCacheKey}, savedHooks=${savedHooks}), downloading fresh bundle...`
    );

    const clientUrl = buildClientBundleUrl(
        remoteVersion,
        remoteHash,
        now(),
        cdnBaseUrl
    );
    console.log(clientUrl);

    const clientResponse = await fetchImpl(clientUrl, {
        cache: 'no-store',
    });
    if (!clientResponse.ok) {
        throw new Error(
            `Failed to download OpenSpell client bundle (${clientResponse.status})`
        );
    }
    const rawClientSource = await clientResponse.text();
    const responseEtag =
        normalizeEtag(clientResponse.headers.get('etag')) ?? remoteEtag;

    // Reflect game hooks from the fresh uninjected source
    await reflector.loadHooksFromSource(rawClientSource);

    // Run OpenLite's multi-scope injection pipeline
    const injectedClient = injectMultiScopeHooks(rawClientSource);

    const newMeta: ClientCacheMeta = {
        version: remoteVersion,
        hash: remoteHash,
        etag: responseEtag,
        cacheKey: targetCacheKey,
        bundleKey: targetBundleKey,
    };

    // Persist new bundle and metadata before removing superseded entries
    await resources.setItem(targetBundleKey, injectedClient);
    await resources.setItem(CLIENT_CACHE_META_KEY, newMeta);
    await resources.setItem(CLIENT_LAST_VERSION_KEY, remoteVersion);

    // Clean up superseded cached bundles so IndexedDB usage stays bounded
    if (cachedMeta?.bundleKey && cachedMeta.bundleKey !== targetBundleKey) {
        await resources.deleteItem(cachedMeta.bundleKey);
    }
    await resources.deleteItem(LEGACY_CLIENT_BUNDLE_KEY);

    console.log(
        `[OpenLite Loader] OpenSpell Client (${targetCacheKey}) downloaded and cached.`
    );

    return injectedClient;
}

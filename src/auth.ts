import { databases, type Scope, type User } from 'harper';
import type { Middleware } from './http.ts';
import { isDevMode } from './options.ts';

const LOOPBACK = String.raw`(?:(?:[\w-]+\.)*localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?`;
// Node's HTTP/2 client leaves out the brackets
const LOOPBACK_HOST = new RegExp(String.raw`^(?:${LOOPBACK}|::1(?::\d+)?)$`, 'i');
const LOOPBACK_ORIGIN = new RegExp(`^https?://${LOOPBACK}$`, 'i');
const SAME_SITE = /^(?:same-origin|same-site|none)$/;

/**
 * Harper's canonical "is this a super_user" check. Matches how Harper itself gates privileged paths
 * (e.g. impersonation, token minting): the resolved user carries `role.permission.super_user === true`.
 */
export function isSuperUser(user: User | undefined): boolean {
	return user?.role?.permission?.super_user === true;
}

/**
 * A Connect middleware that restricts the chain behind it (the Vite dev server) to Harper `super_user`s. A request
 * passes when one of these holds:
 *
 * - It is a local request while Harper's `authorizeLocal` is on: a loopback socket peer AND headers that name only
 *   this machine (see `isSentLocally`). Development on `localhost` then passes with no prompt. Any other hostname or
 *   origin needs credentials.
 * - Harper already resolved a super_user from its credentials (`req.user`, bridged onto the node request by
 *   `registerHttp`; see `hasSuperUser`). The app's other handlers decide whether Harper's authentication runs before
 *   this or after it, so `req.user` can also be unset for a request that has credentials.
 * - It has an `Authorization: Basic` header that checks out here.
 *
 * Otherwise the reply is a `401` with a `WWW-Authenticate: Basic` header, so a browser prompts for credentials.
 *
 * This guards the HTTP surface: the Vite dev server's asset, module-transform and `/@fs/` (arbitrary file read)
 * endpoints. `isUpgradeAuthorized` guards the HMR WebSocket.
 */
export function superUserAuth(scope: Scope, realm: string): Middleware {
	// read once, as Harper does: it doesn't follow a config that is reloaded later
	const authorizeLocalOff = isAuthorizeLocalOff(scope);
	return (req, res, next) => {
		if (authorizeLocalAllows(scope, req) || hasSuperUser(scope, req, authorizeLocalOff)) return next();

		authenticateBasic(scope, req)
			// a session only confirms the user Harper resolved; on its own it is no substitute for Basic here
			.then((user) => user ?? (isSuperUser(req.user) ? authenticateSessionCookie(scope, req) : undefined))
			.then((user) => {
				if (isSuperUser(user)) {
					req.user = user; // surface the authenticated user to the rest of the chain
					return next();
				}
				challenge(res, realm);
			})
			.catch(next);
	};
}

/**
 * Whether the super_user Harper resolved for this request (`req.user`) counts without a further check. Harper also
 * resolves one under `authorizeLocal`, and its version decides which loopback requests that covers. Such a user looks
 * like any other, so unless Harper has the setting off, one counts on loopback only when the request is local by this
 * plugin's rule too, or has an `Authorization` header, which Harper checks instead. A session cookie or a client
 * certificate doesn't rule `authorizeLocal` out: Harper falls back to it when they don't lead to a user.
 */
function hasSuperUser(scope: Scope, req: any, authorizeLocalOff: boolean): boolean {
	if (!isSuperUser(req.user)) return false;
	if (authorizeLocalOff || req.headers?.authorization) return true;
	// turning the trust off has to work here even if Harper resolved a user regardless
	if (isLocalRequest(req) && authorizeLocalSetting(scope) !== false) return true;
	// every address `authorizeLocal` covers in some version of Harper, which is more than `isLocalPeerAddress` accepts
	const address: string = req.socket?.remoteAddress ?? '';
	return address !== '::1' && !address.includes('127.0.0.');
}

/** Validate an `Authorization: Basic` header against Harper's user store; `undefined` when absent/invalid. */
async function authenticateBasic(scope: Scope, req: any): Promise<User | undefined> {
	const header = req.headers?.authorization;
	if (typeof header !== 'string' || !header.startsWith('Basic ')) return undefined;

	const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
	const separator = decoded.indexOf(':');
	if (separator === -1) return undefined; // malformed — no `username:password` pair
	const username = decoded.slice(0, separator);
	const password = decoded.slice(separator + 1);

	try {
		// `authenticateUser` always validates the password. (`getUser` skips it for a null password — the
		// certificate-auth path — so it must not be used here.) The third arg is the request, which Harper
		// uses only for contextual strategies (mTLS, etc.); it's unused for direct credential validation.
		// Bad credentials throw or resolve to a non-super_user; either way the caller falls through to the
		// 401 challenge.
		return await scope.server?.authenticateUser?.(username, password, req);
	} catch {
		return undefined;
	}
}

/**
 * Whether a WebSocket upgrade request may reach the Vite dev server — i.e. whether it represents a Harper
 * `super_user`.
 *
 * The HMR WebSocket is served on Harper's own port (see `setupDevelopment`), so the same super_user gate as
 * the HTTP surface should apply. But Harper runs its auth layer on the HTTP request chain, NOT the upgrade
 * chain — `req.user` is unset here — so we authorize the raw upgrade ourselves, from the three signals a real
 * client carries on a same-origin upgrade, cheapest first:
 *
 *   1. A local request under `authorizeLocal` — mirrors how Harper trusts localhost for the HTTP surface, so
 *      plain `harper dev` works with no prompt (the upgrade carries neither a Basic header nor a cookie, and
 *      `authorizeLocal` sets no cookie). The real socket peer must be loopback (not a spoofable
 *      `X-Forwarded-For`) and the headers must name only this machine (see `isSentLocally`).
 *   2. An `Authorization: Basic` header, validated exactly like the HTTP gate. CLI clients attach it to the
 *      handshake, and so does Chrome once its user has answered the HTTP gate's prompt.
 *   3. The `hdb-session` cookie Harper sets after any successful login (sessions are on by default). Cookies
 *      ARE reliably sent on a same-origin upgrade, so this is the path that carries a logged-in admin's
 *      identity from the page to a remotely-exposed HMR socket.
 *
 * Best-effort and fails closed: a missing global, store, or lookup error yields `false` (the upgrade is then
 * refused), never an unauthenticated pass.
 */
export async function isUpgradeAuthorized(scope: Scope, req: any): Promise<boolean> {
	if (authorizeLocalAllows(scope, req)) return true;
	if (isSuperUser(await authenticateBasic(scope, req))) return true;
	if (isSuperUser(await authenticateSessionCookie(scope, req))) return true;
	return false;
}

function authorizeLocalAllows(scope: Scope, req: any): boolean {
	return (authorizeLocalSetting(scope) ?? isDevMode()) && isLocalRequest(req);
}

function isLocalRequest(req: any): boolean {
	return isLocalPeerAddress(req?.socket?.remoteAddress) && isSentLocally(req.method, req.headers ?? {});
}

/** Anchored at the start, never a substring match: IPv4-compatible `::127.0.0.1` is not loopback. */
function isLocalPeerAddress(address: string | undefined): boolean {
	if (!address) return false;
	return address === '::1' || address.startsWith('127.0.0.') || address.startsWith('::ffff:127.0.0.');
}

/**
 * Whether the headers of a loopback request name nothing but this machine. Clients that are not browsers send neither
 * `Origin` nor `Sec-Fetch-Site`, and name loopback in `Host`.
 *
 * Keep this and `statedOrigin` in step with `nonLocalHeader` and `statedOrigin` in Harper's
 * `security/localTrust.ts`. They are copies because the plugin also runs on Harper versions that don't have them.
 */
function isSentLocally(method: string | undefined, headers: Record<string, any>): boolean {
	// a custom hostname does not count, even if it resolves to this machine
	const authority = headers[':authority'];
	if (authority !== undefined && !LOOPBACK_HOST.test(authority)) return false;
	const host = headers.host;
	if (host !== undefined && !LOOPBACK_HOST.test(host)) return false;
	const origin = statedOrigin(headers);
	// any port, so that a separate frontend dev server keeps working
	if (origin !== undefined) return LOOPBACK_ORIGIN.test(origin);
	const site = headers['sec-fetch-site'];
	if (site === undefined || SAME_SITE.test(site)) return true;
	// following a link to a local page is allowed, as it is for a SameSite=Lax cookie
	return method === 'GET' && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document';
}

/**
 * The `Origin` a request states, or undefined if it states none. `null` counts as none when the browser marks the
 * request as same-origin: a form on a page with a `no-referrer` policy sends that to its own server. A page without an
 * origin sends `null` as well, but it is never same-origin.
 */
function statedOrigin(headers: Record<string, any>): string | undefined {
	return headers.origin === 'null' && headers['sec-fetch-site'] === 'same-origin' ? undefined : headers.origin;
}

/**
 * Harper's `authorizeLocal` setting, or undefined if it is not set and dev mode decides. Harper writes the
 * `AUTHENTICATION_AUTHORIZELOCAL` variable to its config when it starts, so that is where a `true` is read. A `true` that
 * is only in the variable comes from an app's `.env` file, which must not override the config.
 */
function authorizeLocalSetting(scope: Scope): boolean | undefined {
	const isOff = (setting: unknown) => ['false', '0', ''].includes(String(setting).trim().toLowerCase());
	if (isOff(process.env.AUTHENTICATION_AUTHORIZELOCAL)) return false;
	const setting = authenticationConfig(scope, 'authorizeLocal') ?? undefined;
	return setting === undefined ? undefined : !isOff(setting);
}

/**
 * Whether `authorizeLocal` is off in every version of Harper that has this configuration. They all follow a `false` in
 * the config, but older ones read any value of the variable as on, and all of them read a quoted 'false' that way.
 */
function isAuthorizeLocalOff(scope: Scope): boolean {
	const variable = process.env.AUTHENTICATION_AUTHORIZELOCAL;
	return variable === undefined && authenticationConfig(scope, 'authorizeLocal') === false;
}

/**
 * A setting from the `authentication` section of Harper's config. Harper finds one by its path in lower case, joined
 * with `_`, so other spellings of the keys count as well, and the last one in the file wins.
 */
function authenticationConfig(scope: Scope, name: 'authorizeLocal'): unknown {
	const find = (section: unknown, path: string): unknown[] =>
		Object.entries(section ?? {}).flatMap(([key, value]) => {
			const start = key.toLowerCase();
			if (start === path) return [value];
			return path.startsWith(`${start}_`) ? find(value, path.slice(start.length + 1)) : [];
		});
	// `config` is documented by Harper as its parsed config, but missing from its types
	return find((scope.server as any)?.config, `authentication_${name}`.toLowerCase()).at(-1);
}

/**
 * Resolve the user named by a Harper `hdb-session` cookie on the request, or `undefined`. Harper stores
 * sessions in `system.hdb_session` keyed by the id carried in the cookie; the cookie NAME is origin-prefixed
 * (e.g. `localhost_9926-hdb-session`), so we match any cookie whose name ends in `hdb-session` rather than
 * reconstructing Harper's exact prefix. Resolving a user from a session id needs no password — the id is the
 * proof — which is why this uses `getUser` (and why `authenticateBasic`, validating a password, must not).
 */
async function authenticateSessionCookie(scope: Scope, req: any): Promise<User | undefined> {
	const cookieHeader = req?.headers?.cookie;
	if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return undefined;

	// `system.hdb_session` is an internal Harper table; feature-detect it so this stays a no-op outside Harper
	// (unit tests) or on a host that doesn't expose it.
	const sessionStore = (databases as any)?.system?.hdb_session;
	if (typeof sessionStore?.get !== 'function') return undefined;

	for (const id of sessionIds(cookieHeader)) {
		try {
			const session = await sessionStore.get(id);
			const username = session?.user;
			if (typeof username !== 'string' || username.length === 0) continue;
			const user = await scope.server?.getUser?.(username, null, req);
			if (isSuperUser(user)) return user;
		} catch {
			// Unreadable session / store error — try the next candidate, else fall through to undefined.
		}
	}
	return undefined;
}

/** Session ids from every `*hdb-session` cookie in a Cookie header (a request can carry more than one). */
function sessionIds(cookieHeader: string): string[] {
	const ids: string[] = [];
	for (const pair of cookieHeader.split(/;\s*/)) {
		const eq = pair.indexOf('=');
		if (eq === -1) continue;
		const name = pair.slice(0, eq).trim();
		if (name === 'hdb-session' || name.endsWith('-hdb-session')) {
			const value = pair.slice(eq + 1).trim();
			if (value) ids.push(value);
		}
	}
	return ids;
}

/** Send a `401` asking the browser to collect Basic credentials. */
function challenge(res: any, realm: string): void {
	res.statusCode = 401;
	res.setHeader('WWW-Authenticate', `Basic realm="${realm}", charset="UTF-8"`);
	res.setHeader('Content-Type', 'text/plain; charset=utf-8');
	res.end('401 Unauthorized — super_user credentials required.\n');
}
